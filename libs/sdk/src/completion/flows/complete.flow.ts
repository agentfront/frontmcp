// file: libs/sdk/src/completion/flows/complete.flow.ts

import { type AuthoritiesMetadata } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { CompleteRequestSchema, CompleteResultSchema, type AuthInfo } from '@frontmcp/protocol';
import { namespacedName } from '@frontmcp/utils';

import { assertAppLoaded, loadAppOfPlaceholder } from '../../app/lazy/lazy-placeholders';
import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { appIdOfEntry, grantedRegistration, isAppGranted } from '../../auth/app-grant';
import { enforcePublicAccess, publicAccessFor } from '../../auth/public-access.utils';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import {
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowHooksOf,
  ToolEntry,
  type FlowPlan,
  type FlowRunOptions,
  type PromptEntry,
  type ResourceEntry,
  type ScopeEntry,
} from '../../common';
import { availabilityForCall, callSurfaceOf } from '../../common/availability';
import { runOnSurface } from '../../context/call-surface';
import { InvalidInputError, InvalidMethodError } from '../../errors';
import { shortenZodMessage } from '../../errors/validation-issues';
import { ResolvedEntries } from '../../flows/resolved-entries';
import { requestTextForLog } from '../../logger/request-text';
import { grantedPrompt, lookupPrompt } from '../../prompt/prompt-lookup.utils';
import { enforceResourcePublicAccess } from '../../resource/resource-public-access';
import { isEntryEnabled, switchesOf } from '../../surface';
import { hasUIConfig } from '../../tool/ui/ui-shared';
import { appOwnerIdOf } from '../../utils/lineage.utils';

const inputSchema = z.object({
  request: CompleteRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = CompleteResultSchema;

/**
 * Reference types for completion requests
 */
const PromptRefSchema = z.object({
  type: z.literal('ref/prompt'),
  name: z.string(),
});

const ResourceRefSchema = z.object({
  type: z.literal('ref/resource'),
  uri: z.string(),
});

const CompletionRefSchema = z.discriminatedUnion('type', [PromptRefSchema, ResourceRefSchema]);

const stateSchema = z.object({
  ref: CompletionRefSchema,
  argument: z.object({
    name: z.string(),
    value: z.string(),
  }),
  // z.any() used because PromptEntry and ResourceEntry are complex abstract class types
  prompt: z.any().optional() as z.ZodType<PromptEntry | undefined>,
  resource: z.any().optional() as z.ZodType<ResourceEntry | undefined>,
  widgetTools: z.array(z.instanceof(ToolEntry)).optional(),
  // The referenced resource is turned off (its own `enabled` or the server's), so its widget tool names complete nothing
  referenceOff: z.boolean().optional(),
  output: outputSchema,
});

const plan = {
  pre: [
    'parseInput',
    'findReference',
    'checkEnabled',
    'checkAppLoaded',
    'checkPublicAccess',
    'checkAppGrant',
    'checkEntryAuthorities',
    'findWidgetTools',
  ],
  execute: ['complete'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'completion:complete': FlowRunOptions<
      CompleteFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'completion:complete' as const;
const { Stage } = FlowHooksOf<'completion:complete'>(name);

type CompletionRef = z.infer<typeof CompleteRequestSchema>['params']['ref'];

interface CompletionReference {
  prompt?: PromptEntry;
  resource?: ResourceEntry;
}

/** What `resolveHookOwnerId` found for the reference, also none: what the same run's `findReference` serves. */
const resolvedReferences = new ResolvedEntries<CompletionReference>();

/** The prompt or resource a completion refers to, when the scope serves one. */
function findCompletionReference(scope: ScopeEntry, ref: CompletionRef): CompletionReference {
  if (ref.type === 'ref/prompt') return { prompt: lookupPrompt(scope.prompts, ref.name) };
  return { resource: scope.resources.findResourceForUri(ref.uri)?.instance };
}

function referenceKeyOf(ref: CompletionRef): string {
  return ref.type === 'ref/prompt' ? `prompt:${ref.name}` : `resource:${ref.uri}`;
}

/** Upper bound on the `tools/list` pages one widget completion walks. */
const MAX_TOOL_LIST_PAGES = 1000;

/** Whether a completion asks for the `toolName` of a `ui://widget/` URI. */
function isWidgetToolNameCompletion(ref: CompletionRef, argumentName: string): boolean {
  return ref.type === 'ref/resource' && ref.uri.startsWith('ui://widget/') && argumentName === 'toolName';
}

/** Whether `tools/list` listed the tool, under its own name or the app-prefixed name a name conflict gives it. */
function isListedTool(tool: ToolEntry, listedNames: ReadonlySet<string>): boolean {
  const baseName = tool.metadata.id ?? tool.metadata.name;
  return listedNames.has(baseName) || listedNames.has(namespacedName(tool.owner.id, baseName));
}

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class CompleteFlow extends FlowBase<typeof name> {
  static override async resolveHookOwnerId(rawInput: unknown, scope: ScopeEntry): Promise<string | undefined> {
    const parsed = CompletionRefSchema.safeParse(
      (rawInput as { request?: { params?: { ref?: unknown } } } | undefined)?.request?.params?.ref,
    );
    if (!parsed.success) return undefined;
    const ref = parsed.data;
    let reference = findCompletionReference(scope, ref);
    if (!reference.prompt && !reference.resource) {
      await loadRemoteAppCapabilities(scope);
      reference = findCompletionReference(scope, ref);
    }
    const referenced = reference.prompt ?? reference.resource;
    const kind = reference.prompt ? 'prompts' : 'resources';
    if (referenced && (await loadAppOfPlaceholder(scope, referenced, kind))) {
      reference = findCompletionReference(scope, ref);
    }
    const { prompt, resource } = reference;
    resolvedReferences.remember(rawInput, referenceKeyOf(ref), reference);
    if (prompt) return appOwnerIdOf(scope.prompts.lineageOf(prompt) ?? [], prompt.owner);
    return resource ? appOwnerIdOf(scope.resources.lineageOf(resource) ?? [], resource.owner) : undefined;
  }

  logger = this.scopeLogger.child('CompleteFlow');

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: z.infer<typeof CompleteRequestSchema>['params'];
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
    } catch (e) {
      throw new InvalidInputError('Invalid Input', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'completion/complete') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'completion/complete');
    }

    const { ref, argument } = params;

    // Validate ref structure
    if (!ref || !ref.type) {
      throw new InvalidInputError('Reference (ref) is required with type field');
    }

    if (ref.type !== 'ref/prompt' && ref.type !== 'ref/resource') {
      // Cast needed because TypeScript exhaustively checks ref.type, making it 'never' in this branch
      throw new InvalidInputError(
        `Invalid reference type: ${(ref as { type: string }).type}. Expected "ref/prompt" or "ref/resource"`,
      );
    }

    // Validate argument structure
    if (!argument || typeof argument.name !== 'string' || typeof argument.value !== 'string') {
      throw new InvalidInputError('Argument must have "name" and "value" string fields');
    }

    this.state.set({ ref, argument });
    this.logger.verbose('parseInput:done');
  }

  /**
   * Resolve the prompt or resource the completion refers to, before any completer runs.
   * Hookable: gate the referenced entry with Will/Did/Around on 'findReference' or 'complete'.
   */
  @Stage('findReference')
  async findReference() {
    this.logger.verbose('findReference:start');
    const { ref } = this.state.required;
    const lookUp = () => findCompletionReference(this.scope, ref);
    const found = resolvedReferences.find(this.rawInput, referenceKeyOf(ref), lookUp) ?? {};
    const prompt =
      found.prompt && ref.type === 'ref/prompt'
        ? grantedPrompt(this.scope, found.prompt, ref.name, this.authInfo)
        : undefined;
    const resource =
      found.resource && grantedRegistration(this.scope, this.scope.resources, found.resource, this.authInfo);
    // An entry `availableWhen` excludes from this call (its surface, or a process-wide axis) completes
    // nothing, exactly like a reference to an entry that doesn't exist.
    const callSurface = callSurfaceOf(this.input.ctx);
    const isAvailable = (entry: PromptEntry | ResourceEntry | undefined) =>
      entry !== undefined && availabilityForCall(entry.metadata.availableWhen, callSurface) === 'available';
    this.state.set({
      prompt: isAvailable(prompt) ? prompt : undefined,
      resource: isAvailable(resource) ? resource : undefined,
    });
    this.logger.verbose('findReference:done');
  }

  /**
   * A prompt or resource whose `enabled` is off completes nothing, like one `availableWhen` excludes; for a
   * `ui://widget/` resource that is off, no widget tool name either.
   */
  @Stage('checkEnabled')
  async checkEnabled() {
    const { prompt, resource } = this.state;
    const context = this.tryGetContext();
    if (prompt && !(await isEntryEnabled(switchesOf(this.scope, 'prompts', prompt), context, this.logger))) {
      this.state.set('prompt', undefined);
    }
    if (resource && !(await isEntryEnabled(switchesOf(this.scope, 'resources', resource), context, this.logger))) {
      this.state.set({ resource: undefined, referenceOff: true });
    }
  }

  /**
   * A lazy app's prompt or resource that is on and still a placeholder is answered `LAZY_APP_LOAD_FAILED`, as
   * `prompts/get` and `resources/read` answer it: its app did not load.
   */
  @Stage('checkAppLoaded')
  async checkAppLoaded() {
    const entry = this.state.prompt ?? this.state.resource;
    if (entry) assertAppLoaded(entry);
  }

  /** The caller's auth info, as the MCP handler passed it in the call context. */
  private get authInfo(): AuthInfo | undefined {
    return (this.input.ctx as { authInfo?: AuthInfo } | undefined)?.authInfo;
  }

  /**
   * An anonymous caller may complete only the prompts and resources `publicAccess` lists, within its rate limit, as
   * `prompts/get` and `resources/read`.
   */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    const { prompt, resource, ref } = this.state;
    const publicAccess = publicAccessFor(this.scope.auth?.options, this.authInfo);
    if (!publicAccess) return;
    const partition = buildPartitionContext(this.tryGetContext());
    if (prompt) {
      await enforcePublicAccess(
        publicAccess,
        { kind: 'prompt', fullName: prompt.fullName, name: prompt.name },
        this.scope,
        partition,
      );
    } else if (resource && ref?.type === 'ref/resource') {
      await enforceResourcePublicAccess(this.scope, {
        uri: ref.uri,
        resource,
        ctx: { authInfo: this.authInfo },
        partition,
      });
    }
  }

  /** A prompt or resource of an app the caller's token was not granted completes nothing, as its `get` or `read` is refused. */
  @Stage('checkAppGrant')
  async checkAppGrant() {
    const { prompt, resource } = this.state;
    let appId: string | undefined;
    if (prompt) appId = appIdOfEntry(this.scope, prompt, this.scope.prompts.lineageOf(prompt));
    else if (resource) appId = appIdOfEntry(this.scope, resource, this.scope.resources.lineageOf(resource));
    if (!isAppGranted(this.scope, appId, this.authInfo)) this.completeNothing(`app "${appId}" is not granted`);
  }

  /**
   * The referenced prompt's or resource's `authorities`, checked as `prompts/get` and `resources/read` check them. One
   * they refuse completes nothing, like a hidden one, so the answer carries no policy, values or scopes; the server log
   * says why. The flow answers here, so neither its completer nor a `complete` stage hook runs for it.
   */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    const { prompt, resource } = this.state;
    const entry = prompt ?? resource;
    if (!entry) return;

    const authorities = (entry.metadata as unknown as Record<string, unknown>)['authorities'] as
      AuthoritiesMetadata | undefined;
    if (!authorities) return;
    const deniedBy = await this.authoritiesRefusalOf(authorities);
    if (deniedBy === undefined) return;

    this.completeNothing(deniedBy);
  }

  /** Answer without values: the referenced prompt or resource is not for the caller, and the server log says why. */
  private completeNothing(reason: string): void {
    const { prompt, resource } = this.state;
    const entry = prompt ?? resource;
    this.logger.debug(
      `complete: ${prompt ? 'prompt' : 'resource'} "${entry?.fullName || entry?.name}" completes nothing: ${reason}`,
    );
    const output = { completion: { values: [] } };
    this.state.set({ prompt: undefined, resource: undefined, output });
    this.respond(output);
  }

  /** Why `authorities` refuse the caller, or `undefined` when they grant it. */
  private async authoritiesRefusalOf(authorities: AuthoritiesMetadata): Promise<string | undefined> {
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    if (!engine || !ctxBuilder) return AUTHORITIES_NOT_CONFIGURED;
    const result = await engine.evaluate(
      authorities,
      ctxBuilder.build((this.authInfo ?? {}) as Record<string, unknown>),
    );
    if (result.granted) return undefined;
    return result.deniedBy ?? 'policy denied';
  }

  /** For a `ui://widget/` `toolName` completion, the UI tools the caller's `tools:list-tools` flow lists. */
  @Stage('findWidgetTools')
  async findWidgetTools() {
    const { ref, argument } = this.state.required;
    if (!isWidgetToolNameCompletion(ref, argument.name) || this.state.referenceOff) return;
    this.logger.verbose('findWidgetTools:start');

    const uiTools = this.scope.tools.getTools().filter((tool) => hasUIConfig(tool.metadata));
    const listedNames = uiTools.length > 0 ? await this.listToolNames() : new Set<string>();
    this.state.set(
      'widgetTools',
      uiTools.filter((tool) => isListedTool(tool, listedNames)),
    );
    this.logger.verbose('findWidgetTools:done');
  }

  /** Every tool name `tools/list` returns this caller, across all pages; none when listing fails. */
  private async listToolNames(): Promise<Set<string>> {
    const names = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
        const { tools, nextCursor } = await this.scope.runFlowForOutput('tools:list-tools', {
          request: { method: 'tools/list', params: cursor ? { cursor } : {} },
          ctx: { ...(this.input.ctx as object), internalCall: true },
        });
        for (const tool of tools) names.add(tool.name);
        if (!nextCursor) break;
        cursor = nextCursor;
      }
    } catch (e) {
      this.logger.warn(`findWidgetTools: tools/list failed, offering no tool names: ${e}`);
      names.clear();
    }
    return names;
  }

  @Stage('complete')
  async complete() {
    this.logger.verbose('complete:start');
    const { ref, argument } = this.state.required;
    const { prompt, resource } = this.state;

    let values: string[] = [];
    let total: number | undefined;
    let hasMore: boolean | undefined;

    if (ref.type === 'ref/prompt') {
      // Get completion suggestions for a prompt argument
      const { name: promptName } = ref;
      const { name: argName, value: argValue } = argument;

      this.logger.debug(
        `complete: prompt completion for "${requestTextForLog(promptName)}" argument "${requestTextForLog(argName)}" with value "${requestTextForLog(argValue)}"`,
      );

      if (prompt) {
        // Check if the prompt instance has a completer for this argument
        // Completion support is optional - prompts can implement getArgumentCompleter to provide suggestions
        const instance = prompt as any; // PromptInstance may have completer method
        if (typeof instance.getArgumentCompleter === 'function') {
          const completer = instance.getArgumentCompleter(argName);
          if (completer) {
            try {
              const result = await runOnSurface(callSurfaceOf(this.input.ctx), async () => completer(argValue));
              values = result.values || [];
              total = result.total;
              hasMore = result.hasMore;
            } catch (e) {
              shortenZodMessage(e);
              this.logger.warn(
                `complete: completer failed for prompt "${requestTextForLog(promptName)}" argument "${requestTextForLog(argName)}": ${e}`,
              );
            }
          }
        }
      } else {
        this.logger.debug(`complete: prompt "${requestTextForLog(promptName)}" not found`);
      }
    } else if (ref.type === 'ref/resource') {
      // Get completion suggestions for a resource template URI
      const { uri } = ref;
      const { name: argName, value: argValue } = argument;

      this.logger.debug(
        `complete: resource completion for URI "${requestTextForLog(uri)}" argument "${requestTextForLog(argName)}" with value "${requestTextForLog(argValue)}"`,
      );

      // ui:// widget URIs complete with the UI tools findWidgetTools kept for this caller
      if (isWidgetToolNameCompletion(ref, argName)) {
        const widgetTools = this.state.referenceOff ? [] : (this.state.widgetTools ?? []);
        const { toolUI } = this.scope;
        const toolNames = widgetTools.map(({ name, fullName }) =>
          toolUI?.registeredToolName(name) === toolUI?.registeredToolName(fullName) ? name : fullName,
        );

        // Filter by prefix if value is provided
        const prefix = argValue.toLowerCase();
        values = toolNames.filter((name) => name.toLowerCase().startsWith(prefix));
        total = values.length;

        this.logger.debug(
          `complete: found ${values.length} tools with UI config matching "${requestTextForLog(argValue)}"`,
        );
      } else if (resource) {
        // Check if the resource has a completer for this argument
        // Completion support is optional — resources override getArgumentCompleter to provide suggestions
        const completer = resource.getArgumentCompleter(argName);
        if (completer) {
          try {
            const result = await runOnSurface(callSurfaceOf(this.input.ctx), async () => completer(argValue));
            values = result.values || [];
            total = result.total;
            hasMore = result.hasMore;
          } catch (e) {
            shortenZodMessage(e);
            this.logger.warn(
              `complete: completer failed for resource "${requestTextForLog(uri)}" argument "${requestTextForLog(argName)}": ${e}`,
            );
          }
        }
      } else {
        this.logger.debug(`complete: resource "${requestTextForLog(uri)}" not found`);
      }
    }

    // Build the completion result
    const completion: { values: string[]; total?: number; hasMore?: boolean } = { values };
    if (total !== undefined) {
      completion.total = total;
    }
    if (hasMore !== undefined) {
      completion.hasMore = hasMore;
    }

    this.state.set({ output: { completion } });
    this.logger.verbose('complete:done');
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');
    const { output } = this.state.required;
    this.respond(output);
    this.logger.verbose('finalize:done');
  }
}
