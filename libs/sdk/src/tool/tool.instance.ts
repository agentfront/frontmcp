// file: libs/sdk/src/tool/tool.instance.ts

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolRequest } from '@frontmcp/protocol';
import { MAX_TOOL_NAME_LENGTH, namespacedName } from '@frontmcp/utils';

import {
  ToolContext,
  ToolEntry,
  ToolKind,
  type EntryOwnerRef,
  type HookRecord,
  type OutputParseOptions,
  type ParsedToolResult,
  type SafeTransformResult,
  type ScopeEntry,
  type ToolCallArgs,
  type ToolCallExtra,
  type ToolCtorArgs,
  type ToolFunctionTokenRecord,
  type ToolInputOf,
  type ToolInputType,
  type ToolOutputOf,
  type ToolOutputType,
  type ToolRecord,
} from '../common';
import { runningToolOf } from '../context/running-tool';
import { extendOutputSchemaForElicitation } from '../elicitation/helpers';
import { InvalidRegistryKindError } from '../errors';
import { InternalMcpError, InvalidHookFlowError } from '../errors/mcp.error';
import { describeUnreachableEntryClassHooks, unreachableHooksMessage } from '../hooks/entry-class-hooks';
import type HookRegistry from '../hooks/hook.registry';
import { normalizeHooksFromCls } from '../hooks/hooks.utils';
import type ProviderRegistry from '../provider/provider.registry';
import { resolveEntrySchema } from '../schema/entry-schema';
import { parseGiven } from '../schema/parse-given';
import { warnOfSlowPatterns } from '../schema/slow-patterns';
import { toolClassHooksJoin } from './flows/call-tool.flow';
import { resolveStructuredContentValidation, toolOutputPolicies } from './tool-output-policy';
import { buildParsedToolResult, buildParsedToolResultAsync } from './tool.utils';

const looseArgumentsSchema = z.looseObject({});

/**
 * Concrete implementation of a tool that can be executed.
 *
 * **Scope Binding:** The ToolInstance captures its scope and providers at construction time.
 * All operations (hook registration, tool context creation) use the captured scope.
 * If you need a tool to operate in a different scope (e.g., agent scope), you must
 * create a new ToolInstance with that scope's providers.
 */
export class ToolInstance<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends ToolEntry<InSchema, OutSchema, In, Out> {
  /** The provider registry this tool is bound to (captured at construction) */
  private readonly _providers: ProviderRegistry;
  /** The scope this tool operates in (captured at construction from providers) */
  readonly scope: ScopeEntry;
  /** The hook registry for this tool's scope (captured at construction) */
  readonly hooks: HookRegistry;
  /** What this entry registered of its class's hooks */
  classHooks: readonly HookRecord[] = [];

  constructor(record: ToolRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.id || record.metadata.name;
    assertToolNameLength(this.name);
    this.fullName = namespacedName(this.owner.id, this.name);
    this.scope = this._providers.getActiveScope();
    this.hooks = this.scope.hooks;

    // A Zod raw shape, a Standard Schema or a JSON Schema object
    this.inputSchema = (record.metadata.inputSchema ?? {}) as InSchema;

    // @internal: rawInputSchema is set by OpenAPI adapter via passthrough, not user-facing
    const meta = record.metadata as unknown as Record<string, unknown>;
    this.rawInputSchema = meta['rawInputSchema'];

    // IMPORTANT: keep the *raw* outputSchema (string literal, zod, raw shape, or array)
    this.outputSchema = record.metadata.outputSchema as OutSchema;

    // @internal: rawOutputSchema is set by OpenAPI adapter via passthrough, not user-facing
    this.rawOutputSchema = meta['rawOutputSchema'];

    this.ready = this.initialize();
  }

  protected async initialize() {
    // Valid flows for tool hooks
    const validFlows = ['tools:call-tool', 'tools:list-tools'];

    const allHooks = normalizeHooksFromCls(this.record.provide);

    // Separate valid and invalid hooks
    const validHooks = allHooks.filter((hook) => validFlows.includes(hook.metadata.flow));
    const invalidHooks = allHooks.filter((hook) => !validFlows.includes(hook.metadata.flow));

    // Throw error for invalid hooks (fail fast)
    if (invalidHooks.length > 0) {
      const className = (this.record.provide as any)?.name ?? 'Unknown';
      const invalidFlowNames = invalidHooks.map((h) => h.metadata.flow).join(', ');
      throw new InvalidHookFlowError(
        `Tool "${className}" has hooks for unsupported flows: ${invalidFlowNames}. ` +
          `Only tool flows (${validFlows.join(', ')}) are supported on tool classes.`,
      );
    }

    // Fail fast on hooks that would never run on this class (#678)
    const unreachable = describeUnreachableEntryClassHooks(validHooks, toolClassHooksJoin, ['tools:list-tools']);
    if (unreachable.length > 0) {
      const className = (this.record.provide as { name?: string } | undefined)?.name ?? 'Unknown';
      throw new InvalidHookFlowError(unreachableHooksMessage('Tool', className, unreachable));
    }

    // Register valid hooks
    if (validHooks.length > 0) {
      this.classHooks = validHooks;
      await this.hooks.registerHooks(this.record.provide, ...validHooks);
    }

    // A schema with no JSON Schema to list, or arguments that are not an object, stop startup here
    this.getInputJsonSchema();
    this.getOutputJsonSchema();
    const { inputSchema, outputSchema } = this;
    warnOfSlowPatterns(`Tool "${this.name}"`, { inputSchema, outputSchema }, this.scope);
  }

  getMetadata() {
    return this.record.metadata;
  }

  override getOutputSchema() {
    return this.outputSchema;
  }

  /**
   * Get the raw JSON Schema for output, optionally extended with elicitation fallback type.
   *
   * When elicitation is enabled in scope configuration, the output schema is
   * automatically wrapped in a oneOf union to allow either the original output
   * OR an elicitation pending response. This is transparent to consumers.
   */
  override getRawOutputSchema(): unknown {
    // Prefer an explicit passthrough JSON Schema (OpenAPI / remote tools); otherwise derive
    // JSON Schema from the declared Zod-shape / z.object() outputSchema so hand-authored tools
    // advertise their output in tools/list — symmetric with how inputSchema is advertised.
    const baseSchema = this.rawOutputSchema ?? this.getOutputJsonSchema() ?? undefined;

    // Check if elicitation is enabled in scope (default: false)
    const elicitationEnabled = this.scope.metadata.elicitation?.enabled === true;

    if (elicitationEnabled && baseSchema !== undefined && baseSchema !== null) {
      // Extend schema to include elicitation fallback response type
      return extendOutputSchemaForElicitation(baseSchema as Record<string, unknown>);
    }

    return baseSchema;
  }

  /**
   * Get the provider registry for this tool.
   * Used by flows to build context-aware providers for CONTEXT-scoped dependencies.
   */
  get providers(): ProviderRegistry {
    return this._providers;
  }

  override create(input: ToolCallArgs, ctx: ToolCallExtra): ToolContext<InSchema, OutSchema, In, Out> {
    const metadata = this.metadata;
    // Use context-aware providers from flow if available, otherwise use default providers.
    // Context providers include scoped providers from plugins (e.g., RememberPlugin).
    const providers = ctx.contextProviders ?? this._providers;
    const scope = this._providers.getActiveScope();
    const logger = scope.logger;
    const authInfo = ctx.authInfo;
    const progressToken = ctx.progressToken;

    const toolCtorArgs: ToolCtorArgs<In> = {
      metadata,
      input: input as In,
      providers,
      logger,
      authInfo,
      progressToken,
      signal: ctx.signal,
    };
    const context = this.construct(toolCtorArgs);
    context._toolInternal = runningToolOf(this);
    return context;
  }

  private construct(args: ToolCtorArgs<In>): ToolContext<InSchema, OutSchema, In, Out> {
    switch (this.record.kind) {
      case ToolKind.CLASS_TOKEN:
        return new this.record.provide(args) as ToolContext<InSchema, OutSchema, In, Out>;
      case ToolKind.FUNCTION:
        return new FunctionToolContext<InSchema, OutSchema, In, Out>(this.record, args);
      default:
        // TypeScript exhaustive check - catches deprecated REMOTE or unknown kinds
        throw new InvalidRegistryKindError('tool', (this.record as { kind: string }).kind);
    }
  }

  override async parseInput(input: CallToolRequest['params']): Promise<CallToolRequest['params']['arguments']> {
    // Tools backed by raw JSON Schema cannot be validated with the local Zod raw shape.
    // Preserve their object arguments instead of stripping everything to `{}`.
    // This covers remote tools plus local adapters (including ESM) that provide
    // rawInputSchema for discovery/runtime interoperability.
    const isRemoteTool = this.metadata.annotations?.['frontmcp:remote'] === true;
    const hasRawJsonSchema = this.rawInputSchema !== undefined && this.rawInputSchema !== null;

    if (isRemoteTool || hasRawJsonSchema) {
      // Pass through all arguments without stripping unknown keys
      return looseArgumentsSchema.parse(input.arguments ?? {});
    }

    // Zod parses as declared; any other schema validates through its own `~standard.validate`, which may be async
    const resolved = resolveEntrySchema(this.inputSchema);
    const args = resolved.vendor === 'zod' ? input.arguments : (input.arguments ?? {});
    return (await parseGiven(resolved.zod, args)) as CallToolRequest['params']['arguments'];
  }

  /**
   * Turn the raw tool function result into an MCP-compliant CallToolResult:
   *   - `content`: list of ContentBlocks (text / image / audio / resource / resource_link)
   *   - `structuredContent`: sanitized JSON when outputSchema is "json-like"
   *
   * Rules:
   *   - If outputSchema is a JS array → multiple content items, each with its own type.
   *   - Primitive → stringifies into a TextContent block.
   *   - image/audio/resource/resource_link → passed through as-is.
   *   - JSON / structured → JSON.stringify for text, and full sanitized JSON in structuredContent.
   */
  override parseOutput(raw: Out | Partial<Out> | any, options?: OutputParseOptions): ParsedToolResult {
    const descriptor = this.outputSchema as any;

    return buildParsedToolResult(descriptor, raw, this.withOwnOutputPolicy(options));
  }

  override safeParseOutput(
    raw: Out | Partial<Out> | any,
    options?: OutputParseOptions,
  ): SafeTransformResult<ParsedToolResult> {
    const descriptor = this.outputSchema as any;
    try {
      return { success: true, data: buildParsedToolResult(descriptor, raw, this.withOwnOutputPolicy(options)) };
    } catch (error: any) {
      return { success: false, error };
    }
  }

  override async safeParseOutputAsync(
    raw: Out | Partial<Out> | unknown,
    options?: OutputParseOptions,
  ): Promise<SafeTransformResult<ParsedToolResult>> {
    try {
      const data = await buildParsedToolResultAsync(this.outputSchema, raw, this.withOwnOutputPolicy(options));
      return { success: true, data };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  /** The caller's options, with the tool's own `validateStructuredContent` (Tool > App > server) and `outputJsonSchema`. */
  private withOwnOutputPolicy(options: OutputParseOptions = {}): OutputParseOptions {
    const outputJsonSchema = options.outputJsonSchema ?? this.metadata.outputJsonSchema;
    if (options.validateStructuredContent !== undefined) return { ...options, outputJsonSchema };
    const policies = toolOutputPolicies(this as unknown as ToolEntry, this.scope);
    return { ...options, outputJsonSchema, validateStructuredContent: resolveStructuredContentValidation(...policies) };
  }
}

class FunctionToolContext<
  InSchema extends ToolInputType,
  OutSchema extends ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends ToolContext<InSchema, OutSchema, In, Out> {
  constructor(
    private readonly record: ToolFunctionTokenRecord,
    args: ToolCtorArgs<In>,
  ) {
    super(args);
  }

  execute(input: In): Promise<Out> {
    return this.record.provide(input, this);
  }
}

/**
 * The MCP spec caps a tool name at 128 characters; a longer one (a long name, or a long ESM or remote namespace before
 * it) stops startup rather than reach clients that reject it.
 */
export function assertToolNameLength(name: string): void {
  if (name.length <= MAX_TOOL_NAME_LENGTH) return;
  throw new InternalMcpError(
    `Tool name "${name.slice(0, 40)}…" is ${name.length} characters long; MCP allows at most ${MAX_TOOL_NAME_LENGTH}. ` +
      "Shorten the tool's name, or give its App.esm() / App.remote() app a shorter `namespace`.",
    'TOOL_NAME_TOO_LONG',
  );
}
