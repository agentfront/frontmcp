// file: libs/sdk/src/resource/resource.instance.ts

import { matchUriTemplate, namespacedName, parseUriTemplate } from '@frontmcp/utils';

import {
  ResourceContext,
  ResourceEntry,
  ResourceKind,
  ResourceTemplateKind,
  type EntryOwnerRef,
  type HookRecord,
  type ParsedResourceResult,
  type ResourceCtorArgs,
  type ResourceFunctionRecord,
  type ResourceMetadata,
  type ResourceReadExtra,
  type ResourceRecord,
  type ResourceSafeTransformResult,
  type ResourceTemplateMetadata,
  type ResourceTemplateRecord,
  type ScopeEntry,
} from '../common';
import { FrontMcpContextStorage } from '../context/frontmcp-context-storage';
import { EntrySchemaError, InvalidRegistryKindError } from '../errors';
import { InvalidHookFlowError, InvalidInputError } from '../errors/mcp.error';
import { describeUnreachableEntryClassHooks, unreachableHooksMessage } from '../hooks/entry-class-hooks';
import type HookRegistry from '../hooks/hook.registry';
import { normalizeHooksFromCls } from '../hooks/hooks.utils';
import type ProviderRegistry from '../provider/provider.registry';
import { resolveEntrySchema } from '../schema/entry-schema';
import { safeParseGiven } from '../schema/parse-given';
import { warnOfSlowPatterns } from '../schema/slow-patterns';
import { buildResourceContent as buildParsedResourceResult } from '../utils/content.utils';
import { resourceClassHooksJoin } from './flows/read-resource.flow';

export class ResourceInstance<
  Params extends Record<string, any> = Record<string, string>,
  Out = unknown,
> extends ResourceEntry<Params, Out> {
  private readonly _providers: ProviderRegistry;
  readonly scope: ScopeEntry;
  readonly hooks: HookRegistry;
  /** What this entry registered of its class's hooks */
  classHooks: readonly HookRecord[] = [];

  /**
   * Get the provider registry for this resource.
   * Used by flows to build context-aware providers for CONTEXT-scoped dependencies.
   */
  get providers(): ProviderRegistry {
    return this._providers;
  }

  /** Parsed URI template info for template resources */
  private templateInfo?: { pattern: RegExp; paramNames: string[] };

  constructor(record: ResourceRecord | ResourceTemplateRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.name;
    this.fullName = namespacedName(this.owner.id, this.name);
    this.scope = this.providers.getActiveScope();
    this.hooks = this.scope.hooks;

    // Determine if this is a template resource
    this.isTemplate = 'uriTemplate' in record.metadata;

    if (this.isTemplate) {
      const templateMetadata = record.metadata as ResourceTemplateMetadata;
      this.uriTemplate = templateMetadata.uriTemplate;
      // Pre-parse the URI template for efficient matching
      this.templateInfo = parseUriTemplate(this.uriTemplate);
      assertParamsSchemaFitsTemplate(templateMetadata, this.templateInfo.paramNames);
      const { paramsSchema } = templateMetadata;
      warnOfSlowPatterns(`Resource template "${this.name}"`, { paramsSchema }, this.scope);
    } else {
      const resourceMetadata = record.metadata as ResourceMetadata;
      this.uri = resourceMetadata.uri;
    }

    this.ready = this.initialize();
  }

  protected async initialize(): Promise<void> {
    // Valid flows for resource hooks
    const validFlows = ['resources:read-resource', 'resources:list-resources', 'resources:list-resource-templates'];

    const allHooks = normalizeHooksFromCls(this.record.provide);

    // Separate valid and invalid hooks
    const validHooks = allHooks.filter((hook) => validFlows.includes(hook.metadata.flow));
    const invalidHooks = allHooks.filter((hook) => !validFlows.includes(hook.metadata.flow));

    // Throw error for invalid hooks (fail fast)
    if (invalidHooks.length > 0) {
      const className = (this.record.provide as any)?.name ?? 'Unknown';
      const invalidFlowNames = invalidHooks.map((h) => h.metadata.flow).join(', ');
      throw new InvalidHookFlowError(
        `Resource "${className}" has hooks for unsupported flows: ${invalidFlowNames}. ` +
          `Only resource flows (${validFlows.join(', ')}) are supported on resource classes.`,
      );
    }

    // Fail fast on hooks that would never run on this class (#678)
    const unreachable = describeUnreachableEntryClassHooks(validHooks, resourceClassHooksJoin, [
      'resources:list-resources',
      'resources:list-resource-templates',
    ]);
    if (unreachable.length > 0) {
      const className = (this.record.provide as { name?: string } | undefined)?.name ?? 'Unknown';
      throw new InvalidHookFlowError(unreachableHooksMessage('Resource', className, unreachable));
    }

    // Register valid hooks
    if (validHooks.length > 0) {
      this.classHooks = validHooks;
      await this.hooks.registerHooks(this.record.provide, ...validHooks);
    }
  }

  getMetadata(): ResourceMetadata | ResourceTemplateMetadata {
    return this.record.metadata;
  }

  /**
   * Get an argument completer for a template parameter.
   *
   * Supports two patterns (both have full DI access via `this.get()`):
   *
   * 1. **Convention-based (preferred):** Define `${argName}Completer` on the resource class.
   *    Example: `async accountNameCompleter(partial: string) { ... }`
   *
   * 2. **Override-based:** Override `getArgumentCompleter(argName)` on the resource class.
   *
   * Convention-based completers take priority over override-based ones.
   */
  override getArgumentCompleter(
    argName: string,
  ):
    | ((
        partial: string,
      ) =>
        | Promise<{ values: string[]; total?: number; hasMore?: boolean }>
        | { values: string[]; total?: number; hasMore?: boolean })
    | null {
    const record = this.record as ResourceRecord | ResourceTemplateRecord;

    // Function-based resources don't have class-based completers
    if (record.kind === ResourceKind.FUNCTION || record.kind === ResourceTemplateKind.FUNCTION) {
      return null;
    }

    const cls = record.provide;
    if (typeof cls !== 'function' || !cls.prototype) {
      return null;
    }

    // Check for convention-based completer: ${argName}Completer method on the class
    const conventionMethodName = `${argName}Completer`;
    const hasConventionMethod = typeof cls.prototype[conventionMethodName] === 'function';

    // Check for override-based completer: getArgumentCompleter overridden from base class
    const hasOverride =
      typeof cls.prototype.getArgumentCompleter === 'function' &&
      cls.prototype.getArgumentCompleter !== ResourceContext.prototype.getArgumentCompleter;

    if (!hasConventionMethod && !hasOverride) {
      return null;
    }

    // Create a real ResourceContext instance with proper DI (same pattern as create())
    const providers = this._providers;
    const scope = providers.getActiveScope();
    const logger = scope.logger;
    const metadata = this.getMetadata();
    const uri = this.isTemplate ? (this.uriTemplate ?? '') : (this.uri ?? '');

    const resourceCtorArgs: ResourceCtorArgs<Record<string, string>> = {
      metadata,
      uri,
      params: {} as Record<string, string>,
      providers,
      logger,
      // The caller of the completion request, from the request context the flow runs in
      authInfo: requestAuthInfoOf(scope),
    };

    const instance = new (cls as unknown as new (args: ResourceCtorArgs) => ResourceContext)(resourceCtorArgs);

    if (hasConventionMethod) {
      return (partial: string) =>
        (
          instance as unknown as Record<
            string,
            (partial: string) => Promise<{ values: string[]; total?: number; hasMore?: boolean }>
          >
        )[conventionMethodName](partial);
    }

    return instance.getArgumentCompleter(argName);
  }

  /**
   * Match a URI against this resource.
   * For static resources: exact match against uri
   * For templates: pattern match and extract parameters
   */
  override matchUri(uri: string): { matches: boolean; params: Params } {
    if (this.isTemplate && this.templateInfo && this.uriTemplate) {
      const params = matchUriTemplate(this.uriTemplate, uri);
      if (params) {
        return { matches: true, params: params as Params };
      }
      return { matches: false, params: {} as Params };
    }

    // Static resource: exact match
    if (this.uri === uri) {
      return { matches: true, params: {} as Params };
    }
    return { matches: false, params: {} as Params };
  }

  /**
   * Create a resource context (class or function wrapper).
   */
  override async parseParams(params: Record<string, string>): Promise<Params> {
    const paramsSchema = this.isTemplate ? (this.metadata as ResourceTemplateMetadata).paramsSchema : undefined;
    if (paramsSchema === undefined) return params as Params;
    const parsed = await safeParseGiven(resolveEntrySchema(paramsSchema).zod, params);
    if (!parsed.success) throw new InvalidInputError('Invalid resource template parameters', parsed.error.issues);
    return parsed.data as Params;
  }

  override create(uri: string, params: Params, ctx: ResourceReadExtra): ResourceContext<Params, Out> {
    const metadata = this.metadata;
    // Use context-aware providers from flow if available
    const providers = ctx.contextProviders ?? this.providers;
    const scope = this.providers.getActiveScope();
    const logger = scope.logger;
    const authInfo = ctx.authInfo;

    const resourceCtorArgs: ResourceCtorArgs<Params> = {
      metadata,
      uri,
      params,
      providers,
      logger,
      authInfo,
      signal: ctx.signal,
    };

    const record = this.record as ResourceRecord | ResourceTemplateRecord;

    switch (record.kind) {
      case ResourceKind.CLASS_TOKEN:
      case ResourceTemplateKind.CLASS_TOKEN:
        return new (record.provide as unknown as new (args: ResourceCtorArgs<Params>) => ResourceContext<Params, Out>)(
          resourceCtorArgs,
        );
      case ResourceKind.FUNCTION:
      case ResourceTemplateKind.FUNCTION:
        return new FunctionResourceContext<Params, Out>(record as ResourceFunctionRecord, resourceCtorArgs);
      default:
        // This should be unreachable if all ResourceKind and ResourceTemplateKind values are handled
        throw new InvalidRegistryKindError('resource', (record as any).kind);
    }
  }

  /**
   * Convert the raw resource return value into an MCP ReadResourceResult.
   *
   * @param readUri - The URI that was read; content URIs of a template's result are based on it
   */
  override parseOutput(raw: Out, readUri?: string): ParsedResourceResult {
    const uri = readUri ?? (this.isTemplate ? this.uriTemplate! : this.uri!);
    const mimeType = this.metadata.mimeType;

    // If raw is already in ReadResourceResult format
    if (raw && typeof raw === 'object' && 'contents' in raw) {
      return raw as unknown as ParsedResourceResult;
    }

    // If raw is an array, assume it's an array of content items
    if (Array.isArray(raw)) {
      const contents = raw.map((item, index) => {
        if (item && typeof item === 'object' && ('text' in item || 'blob' in item)) {
          const itemUri = ((item as Record<string, unknown>)['uri'] as string | undefined) || `${uri}#${index}`;
          const itemMimeType = ((item as Record<string, unknown>)['mimeType'] as string | undefined) || mimeType;
          if ('text' in item) {
            return { uri: itemUri, mimeType: itemMimeType, text: (item as Record<string, unknown>)['text'] as string };
          }
          return { uri: itemUri, mimeType: itemMimeType, blob: (item as Record<string, unknown>)['blob'] as string };
        }
        return buildParsedResourceResult(`${uri}#${index}`, item, mimeType);
      });
      return { contents };
    }

    // Single content item
    const content = buildParsedResourceResult(uri, raw, mimeType);
    return { contents: [content] };
  }

  /**
   * Safe version of parseOutput that returns success/error instead of throwing.
   */
  override safeParseOutput(raw: Out, readUri?: string): ResourceSafeTransformResult<ParsedResourceResult> {
    try {
      return { success: true, data: this.parseOutput(raw, readUri) };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
}

/**
 * Resource context for function-decorated resources.
 */
class FunctionResourceContext<
  Params extends Record<string, any> = Record<string, string>,
  Out = unknown,
> extends ResourceContext<Params, Out> {
  constructor(
    private readonly record: ResourceFunctionRecord,
    args: ResourceCtorArgs<Params>,
  ) {
    super(args);
  }

  execute(uri: string, params: Params): Promise<Out> {
    return this.record.provide(uri, params, this);
  }
}

/** The auth info of the request running now, or none outside a request. */
function requestAuthInfoOf(scope: { providers: Pick<ProviderRegistry, 'get'> }): ResourceCtorArgs['authInfo'] {
  try {
    return scope.providers.get(FrontMcpContextStorage).getStore()?.authInfo ?? {};
  } catch {
    return {};
  }
}

/**
 * A template's `paramsSchema` must describe an object whose properties are the template's variables (#1841). Checked
 * against the schema's JSON Schema at startup; a Standard Schema that gives none is checked only when a read runs.
 */
function assertParamsSchemaFitsTemplate(metadata: ResourceTemplateMetadata, variables: string[]): void {
  if (metadata.paramsSchema === undefined) return;
  const entry = `Resource template "${metadata.name}"`;
  let json: Record<string, unknown> | undefined;
  try {
    json = resolveEntrySchema(metadata.paramsSchema).jsonSchema('input');
  } catch {
    return;
  }
  if (!json) return;
  if (json['type'] !== 'object') {
    throw new EntrySchemaError(`${entry}: its paramsSchema must describe an object of the template's variables.`);
  }
  const unknown = Object.keys((json['properties'] ?? {}) as object).filter((name) => !variables.includes(name));
  if (unknown.length > 0) {
    throw new EntrySchemaError(
      `${entry}: its paramsSchema names ${unknown.join(', ')}, which ${metadata.uriTemplate} has no variable for.`,
    );
  }
}
