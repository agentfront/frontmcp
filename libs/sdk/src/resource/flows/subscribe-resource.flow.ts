// file: libs/sdk/src/resource/flows/subscribe-resource.flow.ts

import { AuthorityDeniedError, resolveRequiredScopes, type AuthoritiesMetadata } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { EmptyResultSchema, SubscribeRequestSchema, type AuthInfo } from '@frontmcp/protocol';

import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { appIdOfEntry, assertAppGranted, grantedRegistration } from '../../auth/app-grant';
import { argumentsOf, settledParse } from '../../builtin/authorities/authorities-input';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import {
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowHooksOf,
  type FlowPlan,
  type FlowRunOptions,
  type ResourceEntry,
} from '../../common';
import { availabilityForCall, callSurfaceOf, entryUnavailableError } from '../../common/availability';
import { isResourceKeyFamily } from '../../common/metadata/materialized.metadata';
import { InvalidInputError, InvalidMethodError, ResourceNotFoundError } from '../../errors';
import type { Scope } from '../../scope';
import { assertEntryEnabled, switchesOf } from '../../surface';
import { isUIResourceUri } from '../../tool/ui/ui-shared';
import { isRemotePage, isWidgetServed } from '../../tool/ui/widget-access';
import { mcpRequestConnection, mcpRequestSessionId } from '../../transport/mcp-handlers/mcp-surface';
import { assertResourceKeyParams } from '../materialized/resource-store';
import { resolveResourceForUri } from '../resource-precedence';
import { enforceResourcePublicAccess } from '../resource-public-access';
import { isServedSkillUri, resourceNotFound } from '../served-skill-uri';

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

  private get callerAuthInfo(): Record<string, unknown> {
    return (this.input.ctx as { authInfo?: Record<string, unknown> } | undefined)?.authInfo ?? {};
  }

  /** Refuse what resources/read refuses, with the same error, so a subscription can't reveal a resource it can't read. */
  @Stage('validateResource')
  async validateResource() {
    this.logger.verbose('validateResource:start');

    const { uri } = this.state.required.input;
    const toolUI = this.scope.toolUI;
    // As resources/read answers: a tool's widget has no `availableWhen` of its own, and nothing else is in its namespace
    if (isUIResourceUri(uri) && toolUI?.holdsWidgetUri(uri) && !isRemotePage(this.scope, uri)) {
      const served = await isWidgetServed(this.scope as Scope, toolUI, uri, this.input.ctx, this.tryGetContext());
      if (toolUI.hasWidget(uri) && served) return;
      throw new ResourceNotFoundError(uri);
    }

    // Remote apps list their resources lazily, as resources/read accounts for
    const match = await resolveResourceForUri(this.scope.resources, uri, () => loadRemoteAppCapabilities(this.scope));
    if (!match) throw resourceNotFound(this.scope, uri);
    const { params } = match;
    const resource = grantedRegistration(this.scope, this.scope.resources, match.instance, this.authInfo);

    const { availableWhen } = resource.metadata;
    const surface = callSurfaceOf(this.input.ctx);
    const availability = availabilityForCall(availableWhen, surface);
    if (availability === 'not-offered') throw resourceNotFound(this.scope, uri);
    const entryType = resource.isTemplate ? 'ResourceTemplate' : 'Resource';
    if (availability === 'unavailable') throw entryUnavailableError(entryType, uri, availableWhen, surface);
    await assertEntryEnabled(
      entryType,
      uri,
      switchesOf(this.scope, 'resources', resource),
      this.tryGetContext(),
      this.logger,
    );
    const from: unknown = resource.isTemplate ? (resource.metadata as { from?: unknown }).from : undefined;
    if (isResourceKeyFamily(from)) assertResourceKeyParams(params);
    if (resource.isTemplate && isServedSkillUri(this.scope, uri)) {
      const { assertTemplateServesSkill } = await import('../../skill/sep-2640/resources/index.js');
      await assertTemplateServesSkill(this.scope, { instance: resource, params }, uri, this.callerAuthInfo);
    }
    this.state.set({ resource, params });

    this.logger.verbose('validateResource:done');
  }

  /**
   * `publicAccess`, checked as `resources/read` checks it, so an anonymous caller is never told of a change to a
   * resource it may not read. A subscription is not counted against the rate limit: the check each update repeats
   * would use it up.
   */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    await enforceResourcePublicAccess(this.scope, {
      uri: this.state.required.input.uri,
      resource: this.state.resource,
      ctx: this.input.ctx as { authInfo?: unknown } | undefined,
      partition: buildPartitionContext(this.tryGetContext()),
      count: false,
    });
  }

  /** Refuse a caller whose token was not granted the resource's app, as `resources/read` does. */
  @Stage('checkAppGrant')
  async checkAppGrant() {
    const { resource } = this.state;
    if (!resource) return;
    const appId = appIdOfEntry(this.scope, resource, this.scope.resources.lineageOf(resource));
    assertAppGranted(this.scope, appId, resource.name, this.authInfo);
  }

  private get authInfo(): AuthInfo | undefined {
    return (this.input.ctx as { authInfo?: AuthInfo } | undefined)?.authInfo;
  }

  /**
   * The resource's `authorities`, checked as `resources/read` checks them, so a refused reader is never told of a change.
   * Template parameters its `paramsSchema` refuses are refused here too, once the authorities allow the caller.
   */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    const { resource } = this.state;
    if (!resource) return;
    const params = this.state.params ?? {};
    const parsed = await settledParse(() => resource.parseParams(params));
    await this.enforceAuthorities(resource, argumentsOf({ arguments: params }, parsed));
    if ('error' in parsed) throw parsed.error;
  }

  /** Refuse a caller the resource's `authorities` deny, with a template's parsed parameters as the input they see. */
  private async enforceAuthorities(resource: ResourceEntry, input: Record<string, unknown>): Promise<void> {
    const authorities = (resource.metadata as unknown as Record<string, unknown>)['authorities'] as
      AuthoritiesMetadata | undefined;
    if (!authorities) return;
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    const uri = this.state.input?.uri;
    // A skill the caller may not use is answered as an unknown one, as resources/read answers it
    if ((!engine || !ctxBuilder) && isServedSkillUri(this.scope, uri)) throw resourceNotFound(this.scope, uri);
    if (!engine || !ctxBuilder) {
      throw new AuthorityDeniedError({
        entryType: 'Resource',
        entryName: resource.fullName || resource.name,
        deniedBy: AUTHORITIES_NOT_CONFIGURED,
      });
    }

    const result = await engine.evaluate(authorities, ctxBuilder.build(this.callerAuthInfo, input));
    if (result.granted) return;
    if (isServedSkillUri(this.scope, uri)) throw resourceNotFound(this.scope, uri);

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
      this.logger.info(`subscribe: session subscribed to resource ${uri}`);
    } else {
      this.logger.verbose(`subscribe: session already subscribed to resource ${uri}`);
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
