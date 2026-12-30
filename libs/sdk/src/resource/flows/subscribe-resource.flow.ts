// file: libs/sdk/src/resource/flows/subscribe-resource.flow.ts

import { AuthorityDeniedError, resolveRequiredScopes, type AuthoritiesMetadata } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { EmptyResultSchema, SubscribeRequestSchema } from '@frontmcp/protocol';

import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions, type ResourceEntry } from '../../common';
import { availabilityForCall, callSurfaceOf, entryUnavailableError } from '../../common/availability';
import { isResourceKeyFamily } from '../../common/metadata/materialized.metadata';
import { InvalidInputError, InvalidMethodError, ResourceNotFoundError } from '../../errors';
import { textForLog } from '../../scope/flows/log-text';
import { assertEntryEnabled, switchesOf } from '../../surface';
import { isUIResourceUri } from '../../tool/ui/ui-shared';
import { findServedWidget, isRemotePage } from '../../tool/ui/widget-access';
import { mcpRequestConnection, mcpRequestSessionId } from '../../transport/mcp-handlers/mcp-surface';
import { assertResourceKeyParams } from '../materialized/resource-store';
import { assertResourceAppGranted, enforceResourcePublicAccess } from '../resource-access-gates';

/** A UTF-16 surrogate without its pair: text no URI can encode. */
const LONE_SURROGATE = /\p{Cs}/u;

const inputSchema = z.object({
  request: SubscribeRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = EmptyResultSchema;

const stateSchema = z.object({
  input: z.object({
    uri: z.string().min(1),
  }),
  sessionId: z.string().optional(),
  // z.any() used because ResourceEntry is a complex abstract class type
  resource: z.any().optional() as z.ZodType<ResourceEntry | undefined>,
  // URI template parameters
  params: z.record(z.string(), z.string()).default({}),
  output: outputSchema,
});

const plan = {
  pre: ['parseInput', 'validateResource', 'checkPublicAccess', 'checkAppGrant', 'checkEntryAuthorities'],
  execute: ['subscribe'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'resources:subscribe': FlowRunOptions<
      SubscribeResourceFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'resources:subscribe' as const;
const { Stage } = FlowHooksOf<'resources:subscribe'>(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class SubscribeResourceFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('SubscribeResourceFlow');

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: z.infer<typeof SubscribeRequestSchema>['params'];
    let ctx: unknown;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
      ctx = inputData.ctx;
    } catch (e) {
      throw new InvalidInputError('Invalid Input', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'resources/subscribe') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'resources/subscribe');
    }
    if (LONE_SURROGATE.test(params.uri)) throw new InvalidInputError('The resource URI must be well-formed text');

    // The session the subscription belongs to: a request without one, or a check-only one, subscribes nothing
    const checkOnly = (ctx as { checkOnly?: unknown } | undefined)?.checkOnly === true;
    const sessionId = checkOnly ? undefined : mcpRequestSessionId(ctx);
    this.state.set({ input: params, sessionId });
    this.logger.verbose('parseInput:done');
  }

  /** Refuse what resources/read refuses, with the same error, so a subscription can't reveal a resource it can't read. */
  @Stage('validateResource')
  async validateResource() {
    this.logger.verbose('validateResource:start');

    const { uri } = this.state.required.input;
    const toolUI = this.scope.toolUI;
    // As resources/read answers: a tool's widget has no `availableWhen` of its own, and nothing else is in its namespace
    if (isUIResourceUri(uri) && toolUI?.holdsWidgetUri(uri) && !isRemotePage(this.scope, uri)) {
      const widget = await findServedWidget(this.scope, uri, this.input.ctx, this.tryGetContext());
      if (toolUI.hasWidget(uri) && widget) return;
      throw new ResourceNotFoundError(uri);
    }

    let match = this.scope.resources.findResourceForUri(uri);
    if (!match) {
      // Remote apps list their resources lazily, as resources/read accounts for
      await loadRemoteAppCapabilities(this.scope);
      match = this.scope.resources.findResourceForUri(uri);
    }
    if (!match) throw new ResourceNotFoundError(uri);

    const { availableWhen } = match.instance.metadata;
    const surface = callSurfaceOf(this.input.ctx);
    const availability = availabilityForCall(availableWhen, surface);
    if (availability === 'not-offered') throw new ResourceNotFoundError(uri);
    const entryType = match.instance.isTemplate ? 'ResourceTemplate' : 'Resource';
    if (availability === 'unavailable') throw entryUnavailableError(entryType, uri, availableWhen, surface);
    await assertEntryEnabled(
      entryType,
      uri,
      switchesOf(this.scope, 'resources', match.instance),
      this.tryGetContext(),
      this.logger,
    );
    const from: unknown = match.instance.isTemplate ? (match.instance.metadata as { from?: unknown }).from : undefined;
    if (isResourceKeyFamily(from)) assertResourceKeyParams(match.params);
    this.state.set({ resource: match.instance, params: match.params });

    this.logger.verbose('validateResource:done');
  }

  /** An anonymous caller subscribes to only the resources `publicAccess.resources` lists, within its rate limit. */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    await enforceResourcePublicAccess(this.scope, {
      uri: this.state.required.input.uri,
      resource: this.state.resource,
      ctx: this.input.ctx,
      context: this.tryGetContext(),
    });
  }

  /** The app of the resource needs the grant of the caller's token, where `incrementalAuth.coverAllEntries` says so. */
  @Stage('checkAppGrant')
  async checkAppGrant() {
    assertResourceAppGranted(this.scope, this.state.resource, this.input.ctx);
  }

  /** The resource's `authorities`, checked as `resources/read` checks them, so a refused reader is never told of a change. */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    const { resource } = this.state;
    if (!resource) return;

    const authorities = (resource.metadata as unknown as Record<string, unknown>)['authorities'] as
      | AuthoritiesMetadata
      | undefined;
    if (!authorities) return;
    if (!engine || !ctxBuilder) {
      throw new AuthorityDeniedError({
        entryType: 'Resource',
        entryName: resource.fullName || resource.name,
        deniedBy: AUTHORITIES_NOT_CONFIGURED,
      });
    }

    const authInfo = (this.input.ctx as { authInfo?: Record<string, unknown> } | undefined)?.authInfo ?? {};
    // A template's URI parameters are the input its authorities see, as a read checks them
    const result = await engine.evaluate(authorities, ctxBuilder.build(authInfo, this.state.params ?? {}));
    if (result.granted) return;

    const scopeMapping = this.scope.authoritiesScopeMapping;
    throw new AuthorityDeniedError({
      entryType: 'Resource',
      entryName: resource.fullName || resource.name,
      deniedBy: result.deniedBy ?? 'policy denied',
      denial: result.denial,
      requiredScopes:
        scopeMapping && result.denial ? resolveRequiredScopes(result.denial, scopeMapping, authorities) : undefined,
    });
  }

  @Stage('subscribe')
  async subscribe() {
    this.logger.verbose('subscribe:start');
    const { uri } = this.state.required.input;
    const { sessionId } = this.state;
    // A 2026-07-28 `subscriptions/listen` stream holds its subscriptions itself, and an update's access check only checks
    if (!sessionId) {
      this.logger.verbose('subscribe: no session ID in the request context, or a check-only request');
      return;
    }

    const connection = mcpRequestConnection(this.input.ctx);
    const platformEnv = this.tryGetContext()?.platformEnv;
    const isNew = this.scope.notifications.subscribeResource(sessionId, uri, platformEnv, connection);

    if (isNew) {
      this.logger.info(`subscribe: session subscribed to resource ${textForLog(uri)}`);
    } else {
      this.logger.verbose(`subscribe: session already subscribed to resource ${textForLog(uri)}`);
    }

    this.logger.verbose('subscribe:done');
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');
    // Per MCP spec, resources/subscribe returns an empty result
    this.respond({});
    this.logger.verbose('finalize:done');
  }
}
