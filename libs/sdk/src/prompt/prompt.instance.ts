// file: libs/sdk/src/prompt/prompt.instance.ts

import { GetPromptResultSchema, type GetPromptResult } from '@frontmcp/protocol';
import { namespacedName } from '@frontmcp/utils';

import {
  PromptContext,
  PromptEntry,
  PromptKind,
  type EntryOwnerRef,
  type HookRecord,
  type ParsedPromptResult,
  type PromptCtorArgs,
  type PromptFunctionTokenRecord,
  type PromptGetExtra,
  type PromptMetadata,
  type PromptRecord,
  type PromptSafeTransformResult,
  type ScopeEntry,
} from '../common';
import {
  EntrySchemaError,
  InvalidHookFlowError,
  InvalidInputError,
  InvalidRegistryKindError,
  MissingPromptArgumentError,
} from '../errors';
import { describeUnreachableEntryClassHooks, unreachableHooksMessage } from '../hooks/entry-class-hooks';
import type HookRegistry from '../hooks/hook.registry';
import { normalizeHooksFromCls } from '../hooks/hooks.utils';
import type ProviderRegistry from '../provider/provider.registry';
import { assertObjectInputJsonSchema, requiredJsonSchema, resolveEntrySchema } from '../schema/entry-schema';
import { safeParseGiven } from '../schema/parse-given';
import { warnOfSlowPatterns } from '../schema/slow-patterns';
import { promptClassHooksJoin } from './flows/get-prompt.flow';
import { buildParsedPromptResult } from './prompt.utils';

export class PromptInstance extends PromptEntry {
  private readonly _providers: ProviderRegistry;
  readonly scope: ScopeEntry;
  readonly hooks: HookRegistry;
  /** What this entry registered of its class's hooks */
  classHooks: readonly HookRecord[] = [];

  constructor(record: PromptRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record, undefined, withSchemaArguments(record.metadata));
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.name;
    this.fullName = namespacedName(this.owner.id, this.name);
    this.scope = this._providers.getActiveScope();
    this.hooks = this.scope.hooks;

    this.ready = this.initialize();
  }

  protected async initialize(): Promise<void> {
    warnOfSlowPatterns(`Prompt "${this.name}"`, { argsSchema: this.metadata.argsSchema }, this.scope);
    const validFlows = ['prompts:get-prompt', 'prompts:list-prompts'];
    const hooks = normalizeHooksFromCls(this.record.provide);
    const className = (this.record.provide as { name?: string } | undefined)?.name ?? this.name;

    // Fail fast on hooks of other flows, as the other entry classes do
    const invalidHooks = hooks.filter((hook) => !validFlows.includes(hook.metadata.flow));
    if (invalidHooks.length > 0) {
      throw new InvalidHookFlowError(
        `Prompt "${className}" has hooks for unsupported flows: ${invalidHooks.map((h) => h.metadata.flow).join(', ')}. ` +
          `Only prompt flows (${validFlows.join(', ')}) are supported on prompt classes.`,
      );
    }

    // Fail fast on hooks that would never run on this class (#678)
    const unreachable = describeUnreachableEntryClassHooks(hooks, promptClassHooksJoin, ['prompts:list-prompts']);
    if (unreachable.length > 0) {
      throw new InvalidHookFlowError(unreachableHooksMessage('Prompt', className, unreachable));
    }

    if (hooks.length > 0) {
      this.classHooks = hooks;
      await this.hooks.registerHooks(this.record.provide, ...hooks);
    }
  }

  getMetadata(): PromptMetadata {
    return this.record.metadata;
  }

  /**
   * Get the provider registry for this prompt.
   * Used by flows to build context-aware providers for CONTEXT-scoped dependencies.
   */
  get providers(): ProviderRegistry {
    return this._providers;
  }

  /**
   * Create a prompt context (class or function wrapper).
   */
  override create(args: Record<string, unknown>, ctx: PromptGetExtra): PromptContext {
    const metadata = this.metadata;
    // Use context-aware providers from flow if available
    const providers = ctx.contextProviders ?? this._providers;
    const scope = this._providers.getActiveScope();
    const logger = scope.logger;
    const authInfo = ctx.authInfo;

    const promptCtorArgs: PromptCtorArgs = {
      metadata,
      args,
      providers,
      logger,
      authInfo,
      signal: ctx.signal,
    };

    const record = this.record;

    switch (record.kind) {
      case PromptKind.CLASS_TOKEN:
        return new (record.provide as unknown as new (args: PromptCtorArgs) => PromptContext)(promptCtorArgs);
      case PromptKind.FUNCTION:
        return new FunctionPromptContext(record as PromptFunctionTokenRecord, promptCtorArgs);
      default:
        // Exhaustive check: TypeScript will error if a new PromptKind is added but not handled
        // The assertion below catches runtime cases that TypeScript can't detect
        throw new InvalidRegistryKindError('prompt', (record as { kind: string }).kind);
    }
  }

  /**
   * Parse and validate arguments: with `argsSchema`, the value the schema gives (a refusal is `INVALID_INPUT` with
   * each issue's path); otherwise the arguments, once each required one is present.
   * @param args Arguments from the MCP request
   * @returns Validated arguments
   */
  override async parseArguments(args?: Record<string, string>): Promise<Record<string, unknown>> {
    const { argsSchema } = this.metadata;
    if (argsSchema === undefined) return this.listedArguments(args);
    const parsed = await safeParseGiven(resolveEntrySchema(argsSchema).zod, args ?? {});
    if (!parsed.success) throw new InvalidInputError('Invalid prompt arguments', parsed.error.issues);
    return parsed.data as Record<string, unknown>;
  }

  private listedArguments(args?: Record<string, string>): Record<string, string> {
    const argDefs = this.metadata.arguments ?? [];
    const result: Record<string, string> = {};

    // Check required arguments
    for (const argDef of argDefs) {
      const value = args?.[argDef.name];
      if (argDef.required && (value === undefined || value === null)) {
        throw new MissingPromptArgumentError(argDef.name);
      }
      if (value !== undefined) {
        result[argDef.name] = value;
      }
    }

    // Include any additional arguments not in the definition
    if (args) {
      for (const [key, value] of Object.entries(args)) {
        if (!(key in result)) {
          result[key] = value;
        }
      }
    }

    return result;
  }

  /**
   * Convert the raw prompt return value into an MCP GetPromptResult.
   */
  override parseOutput(raw: unknown): ParsedPromptResult {
    return GetPromptResultSchema.parse(buildParsedPromptResult(raw, this.metadata));
  }

  /**
   * Safe version of parseOutput that returns success/error instead of throwing.
   */
  override safeParseOutput(raw: unknown): PromptSafeTransformResult<ParsedPromptResult> {
    try {
      return { success: true, data: this.parseOutput(raw) };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
}

/**
 * Prompt context for function-decorated prompts.
 */
class FunctionPromptContext extends PromptContext {
  constructor(
    private readonly record: PromptFunctionTokenRecord,
    args: PromptCtorArgs,
  ) {
    super(args);
  }

  execute(args: Record<string, unknown>): Promise<GetPromptResult> {
    return this.record.provide(args, this) as Promise<GetPromptResult>;
  }
}

/**
 * A prompt's metadata with `arguments` listed from its `argsSchema` (#1841): each property of the schema's JSON Schema,
 * its description, and whether it is required. A schema that gives no object JSON Schema, or both options set, stops
 * startup with an EntrySchemaError naming the prompt.
 */
function withSchemaArguments(metadata: PromptMetadata): PromptMetadata {
  if (metadata.argsSchema === undefined) return metadata;
  const entry = `Prompt "${metadata.name}"`;
  if (metadata.arguments !== undefined) {
    throw new EntrySchemaError(`${entry}: set arguments or argsSchema, not both: argsSchema lists the arguments.`);
  }
  const json = assertObjectInputJsonSchema(
    entry,
    requiredJsonSchema(entry, 'argsSchema', metadata.argsSchema, 'input', metadata.argsJsonSchema),
    'argsSchema',
  );
  const properties = (json['properties'] ?? {}) as Record<string, { description?: unknown }>;
  const required = new Set(Array.isArray(json['required']) ? json['required'] : []);
  const listed = Object.entries(properties).map(([name, property]) => ({
    name,
    ...(typeof property?.description === 'string' && { description: property.description }),
    required: required.has(name),
  }));
  return { ...metadata, arguments: listed };
}
