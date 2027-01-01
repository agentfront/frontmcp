// file: libs/sdk/src/resource/flows/read-resource.flow.ts

import { AuthorityDeniedError, resolveRequiredScopes } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { ReadResourceRequestSchema, ReadResourceResultSchema, type AuthInfo } from '@frontmcp/protocol';
import { escapeControlCharacters, randomBytes } from '@frontmcp/utils';

import { fitResourceAnswer } from '../../answer';
import { assertAppLoaded, loadAppOfPlaceholder } from '../../app/lazy/lazy-placeholders';
import { callerOfInput, findPersonResource } from '../../app/person-entries.utils';
import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { appIdOfEntry, assertAppGranted, grantedRegistration } from '../../auth/app-grant';
import { argumentsOf, settledParse, type SettledParse } from '../../builtin/authorities/authorities-input';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import {
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  resolveOutputBudget,
  type FlowPlan,
  type FlowRunOptions,
  type OutputPolicy,
  type ResourceContext,
  type ResourceEntry,
  type ScopeEntry,
  type Token,
} from '../../common';
import { availabilityForCall, callSurfaceOf, entryUnavailableError } from '../../common/availability';
import { getPinnedPublicUrl } from '../../common/utils/path.utils';
import { runOnSurface } from '../../context/call-surface';
import {
  InvalidInputError,
  InvalidMethodError,
  isClientFacingError,
  ResourceNotFoundError,
  ResourceReadError,
} from '../../errors';
import { entryFailure } from '../../errors/mcp-answer';
import { invalidOutputFromParseFailure } from '../../errors/mcp.error';
import { shortenZodMessage } from '../../errors/validation-issues';
import { ResolvedEntries } from '../../flows/resolved-entries';
import { entryClassHooksJoin } from '../../hooks/entry-class-hooks';
import { hooksBoundTo } from '../../hooks/hooks.utils';
import { errorMessageForLog, requestTextForLog } from '../../logger/request-text';
import { FlowContextProviders } from '../../provider/flow-context-providers';
import type { Scope } from '../../scope';
import { assertEntryEnabled, switchesOf } from '../../surface';
import { isUIResourceUri } from '../../tool/ui/ui-shared';
import { isRemotePage, isWidgetServed } from '../../tool/ui/widget-access';
import { appOwnerIdOf } from '../../utils/lineage.utils';
import { resolveResourceForUri } from '../resource-precedence';
import { enforceResourcePublicAccess } from '../resource-public-access';
import { isServedSkillUri, resourceNotFound } from '../served-skill-uri';

const inputSchema = z.object({
  request: ReadResourceRequestSchema,
  // z.any() used because ctx is the MCP SDK's ResourceReadExtra type which varies by SDK version
  ctx: z.any(),
});

const outputSchema = ReadResourceResultSchema;

const stateSchema = z.object({
  input: z.object({
    uri: z.string().min(1),
  }),
  // z.any() used because AuthInfo is a complex external type from @frontmcp/protocol
  authInfo: z.any().optional() as z.ZodType<AuthInfo>,
  params: z.record(z.string(), z.string()).default({}), // URI template parameters
  parsedParams: z.record(z.string(), z.unknown()).optional(), // the parameters as the template's paramsSchema gives them
  // z.any() used because ResourceEntry is a complex abstract class type
  resource: z.any() as z.ZodType<ResourceEntry>,
  // z.any() used because ResourceContext is a complex abstract class type
  resourceContext: z.any() as z.ZodType<ResourceContext>,
  // z.any() used because resource output type varies by resource implementation
  rawOutput: z.any().optional(),
  output: outputSchema,
  // Resource owner ID for hook filtering (stored in state instead of mutating rawInput)
  resourceOwnerId: z.string().optional(),
  // Session ID for platform type detection
  sessionId: z.string().optional(),
  // Flag indicating this is a UI resource (ui:// scheme)
  isUIResource: z.boolean().default(false),
  // Pre-resolved UI resource result (if isUIResource is true)
  uiResourceResult: outputSchema.optional(),
  // Why the flow failed, set by the flow runner before the finalize stage
  flowError: z.instanceof(Error).optional(),
});

const plan = {
  pre: [
    'parseInput',
    'ensureRemoteCapabilities',
    'findResource',
    // A hook that switched the resource, or handed one over, hands the run over to the hooks of the resource that runs
    'useResourceHooks',
    'checkEnabled',
    'checkAppLoaded',
    'checkPublicAccess',
    'checkAppGrant',
    'checkEntryAuthorities',
    'createResourceContext',
  ],
  execute: ['execute', 'validateOutput'],
  // After 'finalize' answers: hooks on 'fitAnswer' read and replace `state.output`
  finalize: ['finalize', 'fitAnswer'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'resources:read-resource': FlowRunOptions<
      ReadResourceFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'resources:read-resource' as const;

/** Where the hooks a resource class declares join a run: they run on the instance 'createResourceContext' builds. */
export const resourceClassHooksJoin = entryClassHooksJoin({ flow: name, plan, contextStage: 'createResourceContext' });
const { Stage } = FlowHooksOf<'resources:read-resource'>(name);

/** What `resolveHookOwnerId` matched for the URI of the read, also none: what the same run's `findResource` serves. */
const resolvedResources = new ResolvedEntries<{ instance: ResourceEntry; params: Record<string, string> }>();

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class ReadResourceFlow extends FlowBase<typeof name> {
  static override readonly tracesHooksInAnswer = true;

  static override async resolveHookOwnerId(rawInput: unknown, scope: ScopeEntry): Promise<string | undefined> {
    const uri = (rawInput as { request?: { params?: { uri?: unknown } } } | undefined)?.request?.params?.uri;
    if (typeof uri !== 'string') return undefined;
    let match = await resolveResourceForUri(scope.resources, uri, () => loadRemoteAppCapabilities(scope));
    // A failed sign-in at the remote is answered by `findResource`
    match ??= await findPersonResource(scope, uri, callerOfInput(rawInput)).catch(() => undefined);
    if (match && (await loadAppOfPlaceholder(scope, match.instance, 'resources')))
      match = await resolveResourceForUri(scope.resources, uri);
    resolvedResources.remember(rawInput, uri, match);
    if (!match) return undefined;
    return appOwnerIdOf(scope.resources.lineageOf(match.instance) ?? [], match.instance.owner);
  }

  /** The class of the resource the URI matches, whose `static` hooks run from `parseInput` on (#701). */
  static override resolveHookEntryClass(rawInput: unknown, scope: ScopeEntry): Token | undefined {
    const uri = (rawInput as { request?: { params?: { uri?: unknown } } } | undefined)?.request?.params?.uri;
    if (typeof uri !== 'string') return undefined;
    return resolvedResources.find(rawInput, uri, () => scope.resources.findResourceForUri(uri))?.instance.record
      .provide;
  }

  logger = this.scopeLogger.child('ReadResourceFlow');

  /** The template parameters `checkEntryAuthorities` decided on: as taken from the URI, and their parse. */
  private authorizedParams?: { sent: string; parsed: SettledParse };

  /** The URI the read asks for. */
  get uri(): string {
    return (this.state.input ?? this.input.request.params).uri;
  }

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: any;
    let ctx: any;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
      ctx = inputData.ctx;
    } catch (e) {
      throw new InvalidInputError('Invalid Input', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'resources/read') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'resources/read');
    }

    // Extract sessionId from context for platform type detection
    const sessionId = (ctx as Record<string, unknown> | undefined)?.['sessionId'];

    this.state.set({
      input: params,
      authInfo: ctx.authInfo,
      sessionId: typeof sessionId === 'string' ? sessionId : undefined,
    });
    this.logger.verbose('parseInput:done');
  }

  /**
   * Ensure remote app capabilities are loaded before looking up resources.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');

    // Get all apps from all app registries (same approach as ResourceRegistry.initialize)
    // This finds remote apps that may be in parent scopes
    const appRegistries = this.scope.providers.getRegistries('AppRegistry');
    const remoteApps: Array<{ id: string; ensureCapabilitiesLoaded?: () => Promise<void> }> = [];

    for (const appRegistry of appRegistries) {
      const apps = appRegistry.getApps();
      for (const app of apps) {
        if (app.isRemote) {
          remoteApps.push(app);
        }
      }
    }

    this.logger.verbose(
      `ensureRemoteCapabilities: found ${remoteApps.length} remote app(s) across ${appRegistries.length} registries`,
    );

    if (remoteApps.length === 0) {
      this.logger.verbose('ensureRemoteCapabilities:skip (no remote apps)');
      return;
    }

    // Trigger capability loading for all remote apps in parallel
    const loadPromises = remoteApps.map(async (app) => {
      // Check if app has ensureCapabilitiesLoaded method (remote apps do)
      if ('ensureCapabilitiesLoaded' in app && typeof app.ensureCapabilitiesLoaded === 'function') {
        try {
          await app.ensureCapabilitiesLoaded();
        } catch (error) {
          this.logger.warn(
            `Failed to load capabilities for remote app ${app.id}: ${escapeControlCharacters((error as Error).message)}`,
          );
        }
      }
    });

    await Promise.all(loadPromises);
    this.logger.verbose('ensureRemoteCapabilities:done');
  }

  @Stage('findResource')
  async findResource() {
    this.logger.verbose('findResource:start');

    const { uri } = this.state.required.input;
    // The caller's URI, kept on one line wherever it is logged
    const loggedUri = escapeControlCharacters(requestTextForLog(uri));
    this.logger.verbose(`findResource: looking for resource with URI "${loggedUri}"`);

    if (isUIResourceUri(uri) && (await this.resolveToolWidget(uri))) {
      this.logger.verbose(`findResource: UI resource "${loggedUri}" resolved from cache`);
      this.logger.verbose('findResource:done');
      return;
    }

    // Try to find a resource that matches this URI
    // First try exact URI match, then template matching
    let match = await resolvedResources.find(this.rawInput, uri, () =>
      resolveResourceForUri(this.scope.resources, uri),
    );

    if (!match) {
      // Throws when the resource may be of a remote app this person could not be signed in at
      match = await findPersonResource(this.scope, uri, this.state.authInfo);
      if (!match) {
        this.logger.warn(`findResource: resource for URI "${loggedUri}" not found`);
        throw resourceNotFound(this.scope, uri);
      }
    }

    const { resources } = this.scope;
    const resource = grantedRegistration(this.scope, resources, match.instance, this.state.authInfo);
    this.settleResource(resource, match.params);
    this.logger.verbose('findResource:done');
  }

  /**
   * Hand over the resource a hook standing in for `findResource` found, settled as that stage settles one; its app and
   * `static` hooks run from `useResourceHooks` on.
   */
  resolveResource({ resource, params = {} }: { resource: ResourceEntry; params?: Record<string, string> }): void {
    this.settleResource(resource, params);
  }

  /** Settle the resource this read gets, as `findResource` does: its `availableWhen` checked, the hook owner set. */
  private settleResource(resource: ResourceEntry, params: Record<string, string> = {}): void {
    const { uri } = this;
    const loggedUri = escapeControlCharacters(requestTextForLog(uri));
    // `availableWhen` gates reads by URI, not only the listings: a surface the resource isn't offered
    // on answers like an unknown URI, and a process-wide axis answers EntryUnavailableError.
    const { availableWhen } = resource.metadata;
    const callSurface = callSurfaceOf(this.input.ctx);
    const availability = availabilityForCall(availableWhen, callSurface);
    if (availability === 'not-offered') {
      this.logger.warn(`findResource: resource for URI "${loggedUri}" is not offered on surface "${callSurface}"`);
      throw resourceNotFound(this.scope, uri);
    }
    if (availability === 'unavailable') {
      this.logger.warn(`findResource: resource for URI "${loggedUri}" is unavailable in this environment`);
      throw entryUnavailableError(
        resource.isTemplate ? 'ResourceTemplate' : 'Resource',
        uri,
        availableWhen,
        callSurface,
      );
    }

    // Store resource owner ID in flow state for hook filtering
    if (resource.owner) {
      this.state.set('resourceOwnerId', resource.owner.id);
    }

    this.logger = this.logger.child(`ReadResourceFlow(${loggedUri})`);
    this.state.set({ resource, params });
    this.logger.verbose(`findResource: resource "${resource.name}" found (template: ${resource.isTemplate})`);
  }

  /** Whether `uri` names a tool's widget, kept for 'finalize'; any other `ui://` URI is looked up as a resource. */
  private async resolveToolWidget(uri: string): Promise<boolean> {
    const toolUI = this.scope.toolUI;
    if (!toolUI?.holdsWidgetUri(uri) || isRemotePage(this.scope, uri)) return false;
    // The widget of a tool that is off for this caller, or hidden from it, is answered like one that does not exist
    const ctx = { ...(this.input.ctx as object | undefined), authInfo: this.state.authInfo };
    if (!(await isWidgetServed(this.scope as Scope, toolUI, uri, ctx, this.tryGetContext()))) {
      throw new ResourceNotFoundError(uri);
    }

    const { sessionId, authInfo } = this.state;
    const platformType =
      authInfo?.sessionIdPayload?.platformType ??
      this.tryGetContext()?.platformType ??
      (sessionId ? this.scope.notifications.getPlatformType(sessionId, authInfo) : undefined);

    const { handleUIResourceRead } = await import('../../tool/ui/ui-resource.handler.js');
    const serverUrl = this.tryGetContext()?.metadata.serverUrl ?? getPinnedPublicUrl();
    const uiResult = handleUIResourceRead(uri, toolUI, platformType, serverUrl);
    if (uiResult.error || !uiResult.result) {
      this.logger.warn(
        `findResource: UI resource error - ${escapeControlCharacters(errorMessageForLog(uiResult.error ?? 'no result'))}`,
      );
      throw new ResourceNotFoundError(uri);
    }

    this.state.set({ isUIResource: true, uiResourceResult: uiResult.result });
    return true;
  }

  /** The settled resource's hooks run from here on, in place of the requested one's when a hook switched it. */
  @Stage('useResourceHooks')
  async useResourceHooks() {
    const { resource } = this.state;
    if (!resource) return;
    await this.useEntryHooks(
      appOwnerIdOf(this.scope.resources.lineageOf(resource) ?? [], resource.owner),
      resource.record.provide,
    );
  }

  /** A resource or template whose `enabled` is off is refused with `FEATURE_OFF` and the remedy of its source. */
  @Stage('checkEnabled')
  async checkEnabled() {
    const { resource } = this.state;
    if (!resource) return;
    const entryType = resource.isTemplate ? 'ResourceTemplate' : 'Resource';
    const { uri } = this.state.required.input;
    await assertEntryEnabled(
      entryType,
      uri,
      switchesOf(this.scope, 'resources', resource),
      this.tryGetContext(),
      this.logger,
    );
  }

  /** A lazy app's resource that is on and still a placeholder is answered `LAZY_APP_LOAD_FAILED`: its app did not load. */
  @Stage('checkAppLoaded')
  async checkAppLoaded() {
    const { resource } = this.state;
    if (resource) assertAppLoaded(resource);
  }

  /**
   * An anonymous caller may read only the resources `publicAccess` lists, within its rate limit, as `tools/call` and
   * `prompts/get`. An agent's model reading one of the agent's own resources (`agentPrivateCall`) is not checked: the
   * caller's call to the agent was.
   */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    await enforceResourcePublicAccess(this.scope, {
      uri: this.state.required.input.uri,
      resource: this.state.resource,
      ctx: { ...(this.input.ctx as object | undefined), authInfo: this.state.authInfo },
      partition: buildPartitionContext(this.tryGetContext()),
    });
  }

  /** Refuse a caller whose token was not granted the resource's app, as a call of one of its tools is refused. */
  @Stage('checkAppGrant')
  async checkAppGrant() {
    const { resource, authInfo } = this.state;
    if (!resource) return;
    const appId = appIdOfEntry(this.scope, resource, this.scope.resources.lineageOf(resource));
    assertAppGranted(this.scope, appId, resource.name, authInfo);
  }

  /**
   * Check entry-level authorities (RBAC/ABAC/ReBAC) declared in resource metadata.
   * Hookable: developers can use Will/Did/Around on 'checkEntryAuthorities'.
   * Skips a resource without authorities, and refuses one whose authorities no engine is configured to check.
   */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    this.logger.verbose('checkEntryAuthorities:start');
    const resource = this.state.resource;
    if (!resource) return;

    if (!(resource.metadata as unknown as Record<string, unknown>)['authorities']) {
      this.logger.verbose('checkEntryAuthorities:skip (no authorities)');
      return;
    }

    // Rules on `input.*` decide on the parameters execute() gets: createResourceContext hands it this same parse, and
    // ones the template's paramsSchema refuses fail there
    const params = this.state.params ?? {};
    const parsed = await settledParse(() => resource.parseParams(params));
    this.authorizedParams = { sent: JSON.stringify(params), parsed };
    await this.enforceAuthorities(resource, argumentsOf({ arguments: params }, parsed));
    this.logger.verbose('checkEntryAuthorities:done');
  }

  /** Evaluate the resource's `authorities` on `input` (a template's parameters), and refuse the read when they deny it. */
  private async enforceAuthorities(resource: ResourceEntry, input: Record<string, unknown>): Promise<void> {
    const authorities = (resource.metadata as unknown as Record<string, unknown>)['authorities'];
    if (!authorities) return;
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    // A skill the caller may not use reads as an unknown one (SEP-2640), so its existence doesn't leak
    if (isServedSkillUri(this.scope, this.uri) && (!engine || !ctxBuilder))
      throw resourceNotFound(this.scope, this.uri);
    if (!engine || !ctxBuilder) {
      throw new AuthorityDeniedError({
        entryType: 'Resource',
        entryName: resource.fullName || resource.name,
        deniedBy: AUTHORITIES_NOT_CONFIGURED,
      });
    }

    const authInfo = (this.state.authInfo ?? {}) as Record<string, unknown>;
    const evalCtx = ctxBuilder.build(authInfo, input);
    const result = await engine.evaluate(authorities as import('@frontmcp/auth').AuthoritiesMetadata, evalCtx);

    if (!result.granted && isServedSkillUri(this.scope, this.uri)) throw resourceNotFound(this.scope, this.uri);
    if (!result.granted) {
      let requiredScopes: string[] | undefined;
      const scopeMapping = this.scope.authoritiesScopeMapping;
      if (scopeMapping && result.denial) {
        requiredScopes = resolveRequiredScopes(
          result.denial,
          scopeMapping,
          authorities as import('@frontmcp/auth').AuthoritiesMetadata,
        );
      }

      throw new AuthorityDeniedError({
        entryType: 'Resource',
        entryName: resource.fullName || resource.name,
        deniedBy: result.deniedBy ?? 'policy denied',
        denial: result.denial,
        requiredScopes,
      });
    }
  }

  /**
   * The parameters `execute()` gets: the parse `checkEntryAuthorities` decided on. Ones a hook changed since are parsed
   * and decided on again.
   */
  private async parsedParamsFor(
    resource: ResourceEntry,
    params: Record<string, string>,
  ): ReturnType<ResourceEntry['parseParams']> {
    const authorized = this.authorizedParams;
    if (authorized?.sent === JSON.stringify(params)) {
      if ('error' in authorized.parsed) throw authorized.parsed.error;
      return authorized.parsed.value as Awaited<ReturnType<ResourceEntry['parseParams']>>;
    }
    const parsed = await resource.parseParams(params);
    if (authorized) await this.enforceAuthorities(resource, parsed);
    return parsed;
  }

  @Stage('createResourceContext')
  async createResourceContext() {
    this.logger.verbose('createResourceContext:start');

    // Skip for UI resources - they're already resolved
    if (this.state.isUIResource) {
      this.logger.verbose('createResourceContext: skipping for UI resource');
      return;
    }

    const { ctx } = this.input;
    const { resource, input, params } = this.state.required;

    try {
      // The resource's own provider hierarchy wins over the scope-level instances in the flow deps.
      const sessionKey =
        this.state.sessionId ??
        ctx.authInfo?.sessionId ??
        `req-${Date.now()}-${Buffer.from(randomBytes(16)).toString('hex')}`;
      const resourceViews = await resource.providers.buildViews(sessionKey, new Map(this.deps), this.scope.providers);
      const contextProviders = new FlowContextProviders(resource.providers, resourceViews.context);
      const parsedParams = await this.parsedParamsFor(resource, params);
      this.state.set('parsedParams', parsedParams);
      const context = resource.create(input.uri, parsedParams, { ...ctx, contextProviders });
      // `authorities.pipes` may be async: run them before any hook or execute() reads `this.auth`.
      await context.loadAuthContext();
      this.appendContextHooks(hooksBoundTo(this.scope.hooks.getClsHooks(resource.record.provide, name), context));
      context.mark('createResourceContext');
      this.state.set('resourceContext', context);
      this.logger.verbose('createResourceContext:done');
    } catch (error) {
      if (error instanceof FlowControl || isClientFacingError(error)) throw error;
      shortenZodMessage(error);
      this.logger.error('createResourceContext: failed to create context', error);
      throw new ResourceReadError(input.uri, error instanceof Error ? error : undefined);
    }
  }

  @Stage('execute')
  async execute() {
    this.logger.verbose('execute:start');

    // Skip for UI resources - they're already resolved
    if (this.state.isUIResource) {
      this.logger.verbose('execute: skipping for UI resource');
      return;
    }

    const resourceContext = this.state.resourceContext;
    const { input, resource } = this.state.required;
    // The parameters as the template's paramsSchema gave them, typed as the context's own
    const params = (this.state.parsedParams ?? this.state.required.params) as Record<string, string>;

    if (!resourceContext) {
      this.logger.warn('execute: resourceContext not found, skipping execution');
      return;
    }
    resourceContext.mark('execute');

    try {
      // What the resource does for the caller (a skill:// listing, say) is judged for this call's surface.
      const worker = resource.metadata.worker;
      resourceContext.output = await runOnSurface(callSurfaceOf(this.input.ctx), async () =>
        worker
          ? import('../../offload/read-in-worker.js').then(({ readInWorker }) =>
              readInWorker(resourceContext, resource.record.provide, worker, input.uri, params),
            )
          : resourceContext.execute(input.uri, params),
      );
      this.logger.verbose('execute:done');
    } catch (error) {
      // `this.respond(value)` set the output and ends the read, which validateOutput and finalize treat as returned
      if (error instanceof FlowControl && error.type === 'respond') return;
      // Thrown or passed to this.fail(), a FrontMCP error keeps its code; anything else is RESOURCE_READ_ERROR
      throw entryFailure(error, (cause) => new ResourceReadError(input.uri, cause));
    }
  }

  @Stage('validateOutput')
  async validateOutput() {
    this.logger.verbose('validateOutput:start');

    // Skip for UI resources - they're already resolved
    if (this.state.isUIResource) {
      this.logger.verbose('validateOutput: skipping for UI resource');
      return;
    }

    const { resourceContext } = this.state;
    if (!resourceContext) {
      this.logger.warn('validateOutput: resourceContext not found, skipping validation');
      return;
    }
    resourceContext.mark('validateOutput');

    // Store the RAW output for plugins to inspect
    this.state.set('rawOutput', resourceContext.output);

    this.logger.verbose('validateOutput:done');
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');

    if (this.state.flowError) {
      this.logger.verbose('finalize: skipping, an earlier stage failed');
      return;
    }

    // Handle UI resources - return the pre-resolved result
    if (this.state.isUIResource) {
      const { uiResourceResult, input } = this.state;

      if (!uiResourceResult) {
        this.logger.error('finalize: UI resource result not found in state');
        throw new ResourceReadError(input?.uri || 'unknown', new Error('UI resource result not found'));
      }

      this.respond(uiResourceResult);
      this.logger.verbose('finalize:done (UI resource)');
      return;
    }

    const { resource, rawOutput, input } = this.state;

    if (!resource) {
      this.logger.error('finalize: resource not found in state');
      throw new ResourceReadError('unknown', new Error('Resource not found in state'));
    }

    if (rawOutput === undefined) {
      this.logger.error('finalize: resource output not found in state');
      throw new ResourceReadError(input?.uri || 'unknown', new Error('Resource output not found'));
    }

    // Parse and construct the MCP-compliant output using safeParseOutput
    const parseResult = resource.safeParseOutput(rawOutput, input?.uri);

    if (!parseResult.success) {
      this.logger.error('finalize: output validation failed', {
        resource: resource.metadata.name,
        errors: parseResult.error,
      });

      throw invalidOutputFromParseFailure('Resource', parseResult.error);
    }

    // Respond with the properly formatted MCP result; 'fitAnswer' may replace it
    this.respond(parseResult.data);
    this.logger.verbose('finalize:done');
  }

  /** Fit the read to `output.budget` (App > server); a `ui://` widget is never cut. A plugin can replace this stage. */
  @Stage('fitAnswer')
  async fitAnswer() {
    const { resource, output, isUIResource } = this.state;
    if (!resource || !output || isUIResource) return;
    const appId = appOwnerIdOf(this.scope.resources.lineageOf(resource) ?? [], resource.owner);
    const app = this.scope.apps.getApps().find((candidate) => candidate.id === appId);
    const appOutput = (app?.metadata as { output?: OutputPolicy } | undefined)?.output;
    const budget = resolveOutputBudget(undefined, appOutput, this.scope.metadata.output);
    const fitted = budget && fitResourceAnswer(output, budget);
    if (fitted) this.respond(fitted);
  }

  /** Answer the read. Each answer, a stage's or a hook's, becomes `state.output`, which `fitAnswer` fits. */
  override respond(output: z.infer<typeof outputSchema>): never {
    const answer = outputSchema.parse(output);
    this.state.set('output', answer);
    throw FlowControl.respond(answer);
  }
}
