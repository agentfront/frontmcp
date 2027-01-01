// file: libs/sdk/src/prompt/flows/get-prompt.flow.ts

import { AuthorityDeniedError, resolveRequiredScopes } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { GetPromptRequestSchema, GetPromptResultSchema, type AuthInfo } from '@frontmcp/protocol';

import { assertAppLoaded, loadAppOfPlaceholder } from '../../app/lazy/lazy-placeholders';
import { callerOfInput, findPersonPrompt } from '../../app/person-entries.utils';
import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { appIdOfEntry, assertAppGranted } from '../../auth/app-grant';
import { enforcePublicAccess, publicAccessFor } from '../../auth/public-access.utils';
import {
  argumentsOf,
  authorizedParseOf,
  isStillAuthorized,
  settledParse,
  type AuthorizedParse,
} from '../../builtin/authorities/authorities-input';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import {
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  type FlowPlan,
  type FlowRunOptions,
  type PromptContext,
  type PromptEntry,
  type ScopeEntry,
  type Token,
} from '../../common';
import { availabilityForCall, callSurfaceOf, entryUnavailableError } from '../../common/availability';
import { runOnSurface } from '../../context/call-surface';
import {
  InvalidInputError,
  InvalidMethodError,
  isClientFacingError,
  PromptExecutionError,
  PromptNotFoundError,
} from '../../errors';
import { entryFailure } from '../../errors/mcp-answer';
import { invalidOutputFromParseFailure } from '../../errors/mcp.error';
import { shortenZodMessage } from '../../errors/validation-issues';
import { ResolvedEntries } from '../../flows/resolved-entries';
import { entryClassHooksJoin } from '../../hooks/entry-class-hooks';
import { hooksBoundTo } from '../../hooks/hooks.utils';
import { requestTextForLog } from '../../logger/request-text';
import { FlowContextProviders } from '../../provider/flow-context-providers';
import { assertEntryEnabled, switchesOf } from '../../surface';
import { appOwnerIdOf } from '../../utils/lineage.utils';
import { grantedPrompt, lookupPrompt } from '../prompt-lookup.utils';

const inputSchema = z.object({
  request: GetPromptRequestSchema,
  // z.any() used because ctx is the MCP SDK's PromptGetExtra type which varies by SDK version
  ctx: z.any(),
});

const outputSchema = GetPromptResultSchema;

const stateSchema = z.object({
  input: z.object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.string()).optional(),
  }),
  // Prompt owner ID for hook filtering during execution
  promptOwnerId: z.string().optional(),
  // z.any() used because AuthInfo is a complex external type from @frontmcp/protocol
  authInfo: z.any().optional() as z.ZodType<AuthInfo>,
  // z.any() used because PromptEntry is a complex abstract class type
  prompt: z.any() as z.ZodType<PromptEntry>,
  // Cached parsed arguments to avoid parsing twice (once in createPromptContext, once in execute)
  parsedArgs: z.record(z.string(), z.unknown()).optional(),
  // z.any() used because PromptContext is a complex abstract class type
  promptContext: z.any() as z.ZodType<PromptContext>,
  // z.any() used because prompt output type varies by prompt implementation
  rawOutput: z.any().optional(),
  output: outputSchema,
  // Why the flow failed, set by the flow runner before the finalize stage
  flowError: z.instanceof(Error).optional(),
});

const plan = {
  pre: [
    'parseInput',
    'ensureRemoteCapabilities',
    'findPrompt',
    // A hook that switched the prompt hands the run over to the hooks of the prompt that runs
    'usePromptHooks',
    'checkEnabled',
    'checkAppLoaded',
    'checkPublicAccess',
    'checkAppGrant',
    'checkEntryAuthorities',
    'createPromptContext',
  ],
  execute: ['execute', 'validateOutput'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'prompts:get-prompt': FlowRunOptions<
      GetPromptFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'prompts:get-prompt' as const;

/** Where the hooks a prompt class declares join a run: they run on the instance 'createPromptContext' builds. */
export const promptClassHooksJoin = entryClassHooksJoin({ flow: name, plan, contextStage: 'createPromptContext' });
const { Stage } = FlowHooksOf<'prompts:get-prompt'>(name);

/** What `resolveHookOwnerId` found for the name of the request, also none: what the same run's `findPrompt` serves. */
const resolvedPrompts = new ResolvedEntries<PromptEntry>();

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class GetPromptFlow extends FlowBase<typeof name> {
  static override readonly tracesHooksInAnswer = true;

  static override async resolveHookOwnerId(rawInput: unknown, scope: ScopeEntry): Promise<string | undefined> {
    const promptName = (rawInput as { request?: { params?: { name?: unknown } } } | undefined)?.request?.params?.name;
    if (typeof promptName !== 'string') return undefined;
    let prompt = lookupPrompt(scope.prompts, promptName);
    if (!prompt) {
      await loadRemoteAppCapabilities(scope);
      prompt = lookupPrompt(scope.prompts, promptName);
    }
    // A failed sign-in at the remote is answered by `findPrompt`
    prompt ??= await findPersonPrompt(scope, promptName, callerOfInput(rawInput)).catch(() => undefined);
    if (prompt && (await loadAppOfPlaceholder(scope, prompt, 'prompts')))
      prompt = lookupPrompt(scope.prompts, promptName);
    resolvedPrompts.remember(rawInput, promptName, prompt);
    if (!prompt) return undefined;
    return appOwnerIdOf(scope.prompts.lineageOf(prompt) ?? [], prompt.owner);
  }

  /** The class of the prompt the request names, whose `static` hooks run from `parseInput` on (#701). */
  static override resolveHookEntryClass(rawInput: unknown, scope: ScopeEntry): Token | undefined {
    const promptName = (rawInput as { request?: { params?: { name?: unknown } } } | undefined)?.request?.params?.name;
    if (typeof promptName !== 'string') return undefined;
    return resolvedPrompts.find(rawInput, promptName, () => lookupPrompt(scope.prompts, promptName))?.record.provide;
  }

  logger = this.scopeLogger.child('GetPromptFlow');

  /** The prompt `checkEntryAuthorities` decided on, and the parsed arguments that `createPromptContext` hands it. */
  private authorized?: { prompt: PromptEntry; parse: AuthorizedParse };

  /** The prompt's name: the one `findPrompt` resolved, else the name the request asks for. */
  get promptName(): string {
    return this.state.prompt?.metadata.name ?? (this.state.input ?? this.input.request.params).name;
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

    if (method !== 'prompts/get') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'prompts/get');
    }

    this.state.set({
      input: {
        name: params.name,
        arguments: params.arguments,
      },
      authInfo: ctx.authInfo,
    });
    this.logger.verbose('parseInput:done');
  }

  /**
   * Ensure remote app capabilities are loaded before looking up prompts.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');

    // Get all apps from all app registries (same approach as PromptRegistry.initialize)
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
          this.logger.warn(`Failed to load capabilities for remote app ${app.id}: ${(error as Error).message}`);
        }
      }
    });

    await Promise.all(loadPromises);
    this.logger.verbose('ensureRemoteCapabilities:done');
  }

  @Stage('findPrompt')
  async findPrompt() {
    this.logger.verbose('findPrompt:start');

    const { name } = this.state.required.input;
    this.logger.verbose(`findPrompt: looking for prompt with name "${requestTextForLog(name)}"`);

    let found = resolvedPrompts.find(this.rawInput, name, () => lookupPrompt(this.scope.prompts, name));

    if (!found) {
      // Throws when the prompt is of a remote app this person could not be signed in at
      found = await findPersonPrompt(this.scope, name, this.state.authInfo);
      if (!found) {
        this.logger.warn(`findPrompt: prompt "${requestTextForLog(name)}" not found`);
        throw new PromptNotFoundError(name);
      }
    }
    const prompt = grantedPrompt(this.scope, found, name, this.state.authInfo);

    // `availableWhen` gates prompts/get, not only the listing: a surface the prompt isn't offered on
    // answers like an unknown prompt, and a process-wide axis answers EntryUnavailableError.
    const { availableWhen } = prompt.metadata;
    const callSurface = callSurfaceOf(this.input.ctx);
    const availability = availabilityForCall(availableWhen, callSurface);
    if (availability === 'not-offered') {
      this.logger.warn(`findPrompt: prompt "${requestTextForLog(name)}" is not offered on surface "${callSurface}"`);
      throw new PromptNotFoundError(name);
    }
    if (availability === 'unavailable') {
      this.logger.warn(`findPrompt: prompt "${requestTextForLog(name)}" is unavailable in this environment`);
      throw entryUnavailableError('Prompt', name, availableWhen, callSurface);
    }

    // Store prompt owner ID in state for hook filtering during execution
    this.state.set('promptOwnerId', prompt.owner?.id);

    this.logger = this.logger.child(`GetPromptFlow(${name})`);
    this.state.set('prompt', prompt);
    this.logger.verbose(`findPrompt: prompt "${prompt.name}" found`);
    this.logger.verbose('findPrompt:done');
  }

  /** The settled prompt's hooks run from here on, in place of the requested one's when a hook switched it. */
  @Stage('usePromptHooks')
  async usePromptHooks() {
    const { prompt } = this.state;
    if (!prompt) return;
    await this.useEntryHooks(
      appOwnerIdOf(this.scope.prompts.lineageOf(prompt) ?? [], prompt.owner),
      prompt.record.provide,
    );
  }

  /** A prompt whose `enabled` is off is refused with `FEATURE_OFF` and the remedy of its source. */
  @Stage('checkEnabled')
  async checkEnabled() {
    const { prompt } = this.state.required;
    await assertEntryEnabled(
      'Prompt',
      prompt.name,
      switchesOf(this.scope, 'prompts', prompt),
      this.tryGetContext(),
      this.logger,
    );
  }

  /** A lazy app's prompt that is on and still a placeholder is answered `LAZY_APP_LOAD_FAILED`: its app did not load. */
  @Stage('checkAppLoaded')
  async checkAppLoaded() {
    assertAppLoaded(this.state.required.prompt);
  }

  /**
   * An anonymous caller may get only the prompts `publicAccess` lists, within its rate limit. An agent's
   * model reading one of the agent's own prompts (`agentPrivateCall`) is not checked: the caller's call
   * to the agent was.
   */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    const { prompt, authInfo } = this.state;
    const publicAccess = publicAccessFor(this.scope.auth?.options, authInfo);
    const callerCtx = this.input.ctx as { agentPrivateCall?: boolean } | undefined;
    if (!prompt || !publicAccess || callerCtx?.agentPrivateCall) return;
    await enforcePublicAccess(
      publicAccess,
      { kind: 'prompt', fullName: prompt.fullName, name: prompt.name },
      this.scope,
      buildPartitionContext(this.tryGetContext()),
    );
  }

  /** Refuse a caller whose token was not granted the prompt's app, as a call of one of its tools is refused. */
  @Stage('checkAppGrant')
  async checkAppGrant() {
    const { prompt, authInfo } = this.state;
    if (!prompt) return;
    const appId = appIdOfEntry(this.scope, prompt, this.scope.prompts.lineageOf(prompt));
    assertAppGranted(this.scope, appId, prompt.name, authInfo);
  }

  /**
   * Check entry-level authorities (RBAC/ABAC/ReBAC) declared in prompt metadata.
   * Hookable: developers can use Will/Did/Around on 'checkEntryAuthorities'.
   * Skips a prompt without authorities, and refuses one whose authorities no engine is configured to check.
   */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    this.logger.verbose('checkEntryAuthorities:start');
    const prompt = this.state.prompt;
    if (!prompt) return;

    if (!(prompt.metadata as unknown as Record<string, unknown>)['authorities']) {
      this.logger.verbose('checkEntryAuthorities:skip (no authorities)');
      return;
    }

    // Rules on `input.*` decide on the arguments execute() gets: createPromptContext hands it this same parse, and
    // ones that do not parse fail there
    const input = this.state.input ?? this.input.request.params;
    const parsed = await settledParse(() => prompt.parseArguments(input.arguments));
    this.authorized = { prompt, parse: authorizedParseOf(input, parsed) };
    await this.enforceAuthorities(prompt, argumentsOf(input, parsed));
    this.logger.verbose('checkEntryAuthorities:done');
  }

  /** Evaluate the prompt's `authorities` on `input` (the parsed arguments), and refuse the request when they deny it. */
  private async enforceAuthorities(prompt: PromptEntry, input: Record<string, unknown>): Promise<void> {
    const authorities = (prompt.metadata as unknown as Record<string, unknown>)['authorities'];
    if (!authorities) return;
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    if (!engine || !ctxBuilder) {
      throw new AuthorityDeniedError({
        entryType: 'Prompt',
        entryName: prompt.fullName || prompt.name,
        deniedBy: AUTHORITIES_NOT_CONFIGURED,
      });
    }

    const authInfo = (this.state.authInfo ?? {}) as Record<string, unknown>;
    const evalCtx = ctxBuilder.build(authInfo, input);
    const result = await engine.evaluate(authorities as import('@frontmcp/auth').AuthoritiesMetadata, evalCtx);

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
        entryType: 'Prompt',
        entryName: prompt.fullName || prompt.name,
        deniedBy: result.deniedBy ?? 'policy denied',
        denial: result.denial,
        requiredScopes,
      });
    }
  }

  /**
   * The arguments `execute()` gets: the parse `checkEntryAuthorities` decided on. When a hook changed them or the
   * prompt since, they are parsed and decided on again.
   */
  private async authorizedArguments(
    prompt: PromptEntry,
    input: { arguments?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    const { authorized } = this;
    if (authorized?.prompt === prompt && isStillAuthorized(authorized.parse, input)) {
      const { parsed } = authorized.parse;
      if ('error' in parsed) throw parsed.error;
      return parsed.value as Record<string, unknown>;
    }
    const parsed = await prompt.parseArguments(input.arguments);
    if (authorized) await this.enforceAuthorities(prompt, parsed);
    return parsed;
  }

  @Stage('createPromptContext')
  async createPromptContext() {
    this.logger.verbose('createPromptContext:start');
    const { ctx } = this.input;
    const { prompt, input } = this.state.required;
    // authInfo is optional - access separately to avoid "required" throwing
    const authInfo = this.state.authInfo;

    try {
      // Parse and validate arguments, cache for reuse in execute stage
      const parsedArgs = await this.authorizedArguments(prompt, input);
      this.state.set('parsedArgs', parsedArgs);

      // The prompt's own provider hierarchy wins over the scope-level instances in the flow deps.
      const sessionKey = authInfo?.sessionId ?? 'anonymous';
      const promptViews = await prompt.providers.buildViews(sessionKey, new Map(this.deps), this.scope.providers);
      const contextProviders = new FlowContextProviders(prompt.providers, promptViews.context);
      const context = prompt.create(parsedArgs, { ...ctx, contextProviders });
      // `authorities.pipes` may be async: run them before any hook or execute() reads `this.auth`.
      await context.loadAuthContext();
      this.appendContextHooks(hooksBoundTo(this.scope.hooks.getClsHooks(prompt.record.provide, name), context));
      context.mark('createPromptContext');
      this.state.set('promptContext', context);
      this.logger.verbose('createPromptContext:done');
    } catch (error) {
      if (error instanceof FlowControl || isClientFacingError(error)) throw error;
      shortenZodMessage(error);
      this.logger.error('createPromptContext: failed to create context', error);
      throw new PromptExecutionError(input.name, error instanceof Error ? error : undefined);
    }
  }

  @Stage('execute')
  async execute() {
    this.logger.verbose('execute:start');
    const promptContext = this.state.promptContext;
    const { input, parsedArgs } = this.state.required;

    if (!promptContext) {
      this.logger.warn('execute: promptContext not found, skipping execution');
      return;
    }
    promptContext.mark('execute');

    try {
      // Use cached parsed arguments from createPromptContext stage. What the prompt does for the
      // caller is judged for this call's surface (`getCallSurface()`), as in a tool or resource read.
      promptContext.output = await runOnSurface(callSurfaceOf(this.input.ctx), async () =>
        promptContext.execute(parsedArgs),
      );
      this.logger.verbose('execute:done');
    } catch (error) {
      // `this.respond(value)` set the output and ends the prompt, which validateOutput and finalize treat as returned
      if (error instanceof FlowControl && error.type === 'respond') return;
      // Thrown or passed to this.fail(), a FrontMCP error keeps its code; anything else is PROMPT_EXECUTION_FAILED
      throw entryFailure(error, (cause) => new PromptExecutionError(input.name, cause));
    }
  }

  @Stage('validateOutput')
  async validateOutput() {
    this.logger.verbose('validateOutput:start');
    const { promptContext } = this.state;
    if (!promptContext) {
      this.logger.warn('validateOutput: promptContext not found, skipping validation');
      return;
    }
    promptContext.mark('validateOutput');

    // Store the RAW output for plugins to inspect
    this.state.set('rawOutput', promptContext.output);

    this.logger.verbose('validateOutput:done');
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');
    const { prompt, rawOutput, input, flowError } = this.state;

    if (flowError) {
      this.logger.verbose('finalize: skipping, an earlier stage failed');
      return;
    }

    if (!prompt) {
      this.logger.error('finalize: prompt not found in state');
      throw new PromptExecutionError('unknown', new Error('Prompt not found in state'));
    }

    if (rawOutput === undefined) {
      this.logger.error('finalize: prompt output not found in state');
      throw new PromptExecutionError(input?.name || 'unknown', new Error('Prompt output not found'));
    }

    // Parse and construct the MCP-compliant output using safeParseOutput
    const parseResult = prompt.safeParseOutput(rawOutput);

    if (!parseResult.success) {
      this.logger.error('finalize: output validation failed', {
        prompt: prompt.metadata.name,
        errors: parseResult.error,
      });

      throw invalidOutputFromParseFailure('Prompt', parseResult.error);
    }

    // Respond with the properly formatted MCP result
    this.respond(parseResult.data);
    this.logger.verbose('finalize:done');
  }

  /** Answer the prompt. The answer becomes `state.output`, as in the tool and resource flows. */
  override respond(output: z.infer<typeof outputSchema>): never {
    const answer = outputSchema.parse(output);
    this.state.set('output', answer);
    throw FlowControl.respond(answer);
  }
}
