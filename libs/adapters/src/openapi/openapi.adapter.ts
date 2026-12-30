import {
  LoadError,
  normalizeSsrfOptions,
  OpenAPIToolGenerator,
  type DiagnosticCode,
  type GenerateOptions,
  type McpOpenAPITool,
} from 'mcp-from-openapi';

import { Adapter, DynamicAdapter, type FrontMcpAdapterResponse, type FrontMcpLogger } from '@frontmcp/sdk';
import { escapeControlCharacters, isEdgeRuntime, withShownAddress } from '@frontmcp/utils';

import { OpenApiSpecPoller } from './openapi-spec-poller';
import {
  linesOfPlaces,
  linesOfRequiredNames,
  placesOf,
  schemaWithoutInjected,
  transformsOfTool,
  withCredentialsMarked,
  withoutInputs,
} from './openapi.injected-inputs';
import type { ToolInputTransform } from './openapi.injected-places';
import { shortened } from './openapi.names';
import { outputSchemaOf } from './openapi.output-schema';
import { operationsSentAsJson } from './openapi.request-body';
import {
  cookieKeysOf,
  formatMissingSecurityMappingsError,
  inputSecuritySchemes,
  operationsWithoutScheme,
  toolsWithSeveralCredentials,
  validateSecurityConfiguration,
} from './openapi.security';
import { linesOfSharedNames } from './openapi.shared-names';
import { DOCUMENT_METHODS } from './openapi.spec-utils';
import { createOpenApiTool } from './openapi.tool';
import {
  type ExtendedMcpOpenAPITool,
  type ExtendedToolMetadata,
  type InputTransform,
  type JsonSchemaType,
  type OpenApiAdapterOptions,
  type PostToolTransform,
  type PreToolTransform,
  type PreToolTransformContext,
  type SchemaDescriptionContext,
  type SchemaTransformContext,
  type SchemaTransformFn,
  type ToolTransform,
} from './openapi.types';
import { namesServer, noServerText } from './openapi.utils';

/** The findings for an operation that makes no tool, beside a `$ref` that is not resolved. */
const DROPPED_OPERATION_CODES: DiagnosticCode[] = [
  'TOOL_GENERATION_FAILED',
  'UNSATISFIABLE_SECURITY',
  'UNSUPPORTED_PARAMETER_LOCATION',
  'INVALID_PARAMETER_NAME',
  'MULTIPLE_QUERYSTRING_PARAMETERS',
  'QUERYSTRING_WITH_QUERY_PARAMETERS',
  'QUERYSTRING_PARAMETER_WITHOUT_CONTENT',
];

/**
 * The local file a `url` option names, or `undefined` for a URL to fetch: a `file:` URL, or a string without a
 * `scheme://` prefix (`./openapi.yaml`, `/srv/openapi.json`, `C:\specs\openapi.json`).
 */
export function specFilePath(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    // `file:///C:/specs/x.json` names `C:/specs/x.json` on Windows.
    return decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
  }
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) ? undefined : url;
}

/** Fields that hold a value, not a part of the document: a `$ref` in one is text. */
const VALUE_FIELDS = new Set(['example', 'examples', 'default', 'enum', 'const']);
/** Fields whose keys are names, so that `example` or `$ref` there is the name of a property. */
const NAME_FIELDS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'schemas']);

/** The distinct `$ref`s of `document` that point outside it (not `#...`). */
function externalRefs(document: unknown): string[] {
  const refs = new Set<string>();
  const seen = new Set<object>();
  const stack: { node: unknown; hasNames?: boolean }[] = [{ node: document }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { node, hasNames = false } = next;
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const ref = (node as { $ref?: unknown }).$ref;
    if (!hasNames && typeof ref === 'string' && !ref.startsWith('#')) refs.add(ref);
    for (const [key, value] of Object.entries(node)) {
      if (!hasNames && VALUE_FIELDS.has(key)) continue;
      stack.push({ node: value, hasNames: !hasNames && NAME_FIELDS.has(key) });
    }
  }
  return [...refs];
}

/** The first ten of a list of places or operations, and how many more there are, for a warning. */
function firstOf(list: string[]): string {
  const more = list.length > 10 ? `, and ${list.length - 10} more` : '';
  return escapeControlCharacters(list.slice(0, 10).join(', ')) + more;
}

/** Reserved keys that cannot be used as inputKey (prototype pollution protection) */
const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];

const HTTP_METHODS = [...DOCUMENT_METHODS, 'query'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

/** `includeMethods` / `excludeMethods` in lower case, as the generator compares them; an unknown method is refused. */
function normalizeMethods(
  adapterName: string,
  optionName: 'includeMethods' | 'excludeMethods',
  methods: readonly string[] | undefined,
): HttpMethod[] | undefined {
  return methods?.map((method) => {
    const lowerMethod = method.toLowerCase();
    if (!(HTTP_METHODS as readonly string[]).includes(lowerMethod)) {
      throw new Error(
        `[OpenAPI Adapter: ${adapterName}] generateOptions.${optionName} lists "${method}", which is not an HTTP ` +
          `method; use one of ${HTTP_METHODS.join(', ')}. Filter an additionalOperations method (OpenAPI 3.2) by ` +
          'operation id, with includeOperations or excludeOperations.',
      );
    }
    return lowerMethod as HttpMethod;
  });
}

/** Whether a value injected for `inputKey` is sent in some place of the tool's request. */
function takesValue(tool: McpOpenAPITool, inputKey: string): boolean {
  return placesOf(tool, inputKey).some(({ fill, isNamed }) => isNamed && fill !== 'never');
}

function transformWithoutInputWarning(adapterName: string, finding: string): string {
  return escapeControlCharacters(
    `[OpenAPI Adapter: ${adapterName}] inputTransforms: ${finding}, so the value injected for it is not sent. ` +
      'Since mcp-from-openapi 2.10.0 the headers the HTTP client sets (Authorization, Accept, Content-Type, Host, ' +
      "X-Forwarded-*) are not inputs, and an object body that takes properties it doesn't name is one 'body' input. " +
      'Send a header with the adapter option additionalHeaders (a fixed value) or headersMapper (a value from the ' +
      'request context), and set a body property with bodyMapper.',
  );
}

/**
 * Creates a simple console-based logger for use outside the SDK context.
 */
function createConsoleLogger(prefix: string): FrontMcpLogger {
  const formatMessage = (level: string, msg: string) => `[${prefix}] ${level}: ${msg}`;
  return {
    verbose: (msg: string, ...args: unknown[]) => console.debug(formatMessage('VERBOSE', msg), ...args),
    debug: (msg: string, ...args: unknown[]) => console.debug(formatMessage('DEBUG', msg), ...args),
    info: (msg: string, ...args: unknown[]) => console.info(formatMessage('INFO', msg), ...args),
    warn: (msg: string, ...args: unknown[]) => console.warn(formatMessage('WARN', msg), ...args),
    error: (msg: string, ...args: unknown[]) => console.error(formatMessage('ERROR', msg), ...args),
    child: (childPrefix: string) => createConsoleLogger(`${prefix}:${childPrefix}`),
  };
}

/** The error of a spec that did not load, whose text and printed fields leave out the parts of `url` that can hold a key. */
function withoutSpecAddress(error: unknown, url: string): unknown {
  if (!(error instanceof LoadError)) return error;
  const reason = withShownAddress(error.message, url);
  if (reason !== error.message) return new LoadError(reason);
  Reflect.defineProperty(error, 'context', { enumerable: false });
  return error;
}

@Adapter({
  name: 'openapi',
  description: 'OpenAPI adapter for FrontMCP - Automatically generates MCP tools from OpenAPI specifications',
})
export default class OpenapiAdapter extends DynamicAdapter<OpenApiAdapterOptions> {
  private generator?: OpenAPIToolGenerator;
  private logger: FrontMcpLogger;
  private warnedUnresolvedRefs = false;
  /** The warnings of the last `fetch()`, and of the one that runs. */
  private warned = new Set<string>();
  private warnedNow = new Set<string>();
  public options: OpenApiAdapterOptions;
  private poller: OpenApiSpecPoller | null = null;
  private updateCallbacks = new Set<(response: FrontMcpAdapterResponse) => void>();
  private rebuildChain: Promise<void> = Promise.resolve();
  private readonly methodFilters: {
    includeMethods: HttpMethod[] | undefined;
    excludeMethods: HttpMethod[] | undefined;
  };

  constructor(options: OpenApiAdapterOptions) {
    super();
    this.options = options;
    this.methodFilters = {
      includeMethods: normalizeMethods(options.name, 'includeMethods', options.generateOptions?.includeMethods),
      excludeMethods: normalizeMethods(options.name, 'excludeMethods', options.generateOptions?.excludeMethods),
    };
    // Use provided logger or create console fallback
    this.logger = options.logger ?? createConsoleLogger(`openapi:${options.name}`);

    if (options.baseUrl?.includes('#')) {
      this.logger.warn(
        `[OpenAPI Adapter: ${options.name}] baseUrl has a fragment ('#'), which no request sends, so the paths of the ` +
          'operations are lost. Take it out of baseUrl.',
      );
    }

    // Validate: polling requires URL-based options
    if (options.polling?.enabled && !('url' in options)) {
      throw new Error(
        `[OpenAPI Adapter: ${options.name}] Polling requires URL-based options (use 'url' instead of 'spec').`,
      );
    }
    if (options.polling?.enabled && 'url' in options && specFilePath(options.url) !== undefined) {
      throw new Error(`[OpenAPI Adapter: ${options.name}] Polling requires an http(s) url, not a local file.`);
    }
  }

  /**
   * Receive the SDK logger. Called by the SDK before fetch().
   */
  setLogger(logger: FrontMcpLogger): void {
    this.logger = logger;
  }

  async fetch(): Promise<FrontMcpAdapterResponse> {
    // Lazy load: Initialize generator on first fetch if not already initialized
    if (!this.generator) {
      this.generator = await this.initializeGenerator();
    }

    // Determine if we need security in input
    // If some schemes are named (securitySchemesInInput, or an includeSecurityInInput list), we need all
    // security in input first, then filter to the named ones
    const inputSchemes = inputSecuritySchemes(this.options);
    const hasPerSchemeControl = inputSchemes !== 'all' && inputSchemes.size > 0;
    const includeSecurityInInput = inputSchemes === 'all' || hasPerSchemeControl;

    // Generate tools from OpenAPI spec. Every generate option reaches the generator (the operation
    // filters — includeTags, excludeMethods, includePaths, readOnlyOnly, … — are applied there);
    // only the defaults below differ from mcp-from-openapi's, and the security-input choice is the
    // adapter's own (the per-scheme list is applied by filterSecuritySchemes below).
    const generateOptions = this.options.generateOptions;
    let openapiTools = await this.generator.generateTools({
      ...generateOptions,
      ...this.methodFilters,
      filterFn: this.operationFilter(),
      preferredStatusCodes: generateOptions?.preferredStatusCodes ?? [200, 201, 202, 204],
      includeDeprecated: generateOptions?.includeDeprecated ?? false,
      includeAllResponses: generateOptions?.includeAllResponses ?? true,
      includeSecurityInInput,
    });
    this.warnedNow = new Set();
    this.warnOfNoServer(openapiTools);
    this.warnOfSpecMistakes(this.generator);
    this.warnOfUndefinedSchemes(openapiTools, this.generator.getDocument?.());
    this.warnOfBodiesSentAsJson(openapiTools);
    openapiTools = openapiTools.map((tool) => ({ ...tool, outputSchema: outputSchemaOf(tool) }));

    // If per-scheme control is enabled, filter security inputs
    if (hasPerSchemeControl) {
      openapiTools = openapiTools.map((tool) => this.filterSecuritySchemes(tool, inputSchemes));
    }

    // Validate security configuration
    const validation = validateSecurityConfiguration(openapiTools, this.options);

    // Log security information
    this.logger.info('Security Analysis:');
    this.logger.info(`  Security Risk Score: ${validation.securityRiskScore.toUpperCase()}`);
    this.logger.info(`  Valid Configuration: ${validation.valid ? 'YES' : 'NO'}`);

    if (validation.warnings.length > 0) {
      this.logger.info('Messages:');
      validation.warnings.forEach((warning) => {
        if (warning.startsWith('ERROR:')) {
          this.logger.error(`  - ${warning}`);
        } else if (warning.startsWith('SECURITY WARNING:')) {
          this.logger.warn(`  - ${warning}`);
        } else {
          this.logger.info(`  - ${warning}`);
        }
      });
    }

    // Fail if configuration is invalid and security is required
    if (!validation.valid) {
      throw new Error(formatMissingSecurityMappingsError(this.options.name, openapiTools, validation.missingMappings));
    }

    const partlySigned =
      this.options.requireAllCredentials === undefined ? toolsWithSeveralCredentials(openapiTools) : [];
    if (partlySigned.length > 0) {
      this.warnOnce(
        `Operations that need several credentials: ${partlySigned.length}, such as ${partlySigned.slice(0, 3).join(', ')}. ` +
          'A call is sent with a part of them too. Set `requireAllCredentials: true` to send it only with all of them, ' +
          'or `false` to keep this without the warning.',
      );
    }

    // Apply all transforms to tools
    let transformedTools = openapiTools;

    // 1. Apply description mode (generates description from summary/description)
    if (this.options.descriptionMode && this.options.descriptionMode !== 'summaryOnly') {
      transformedTools = transformedTools.map((tool) => this.applyDescriptionMode(tool));
    }

    // 2. Apply tool transforms (annotations, name, description overrides, etc.)
    if (this.options.toolTransforms) {
      transformedTools = transformedTools.map((tool) => this.applyToolTransforms(tool));
    }

    // 2b. Detect name collisions after tool transforms
    const nameMap = new Map<string, string[]>();
    for (const tool of transformedTools) {
      const meta = tool.metadata as unknown as Record<string, string>;
      const source = `${meta['method']?.toUpperCase() ?? '?'} ${meta['path'] ?? '?'}`;
      const existing = nameMap.get(tool.name);
      if (existing) {
        existing.push(source);
      } else {
        nameMap.set(tool.name, [source]);
      }
    }
    for (const [name, sources] of nameMap) {
      if (sources.length > 1) {
        throw new Error(
          `Tool name collision: "${name}" produced by ${sources.length} operations: ${sources.join(', ')}. ` +
            `Rename conflicting operations in your OpenAPI spec or use toolTransforms.perTool to assign unique names.`,
        );
      }
    }

    this.warnOf(linesOfSharedNames(openapiTools, transformedTools, this.options));

    // 3. Apply input transforms (hide inputs, inject values at runtime)
    if (this.options.inputTransforms) {
      const toolsWithEveryInput = transformedTools;
      const global = withCredentialsMarked(toolsWithEveryInput, this.options.inputTransforms.global ?? []);
      transformedTools = transformedTools.map((tool) => this.applyInputTransforms(tool, global));
      this.warnAboutGlobalTransformsWithoutInput(toolsWithEveryInput);
      this.warnOf(linesOfPlaces(transformedTools));
    }
    this.warnOf(linesOfRequiredNames(transformedTools));
    this.warned = this.warnedNow;

    // 4. Apply schema transforms (modify input/output schema definitions)
    if (this.options.schemaTransforms) {
      transformedTools = transformedTools.map((tool) => this.applySchemaTransforms(tool));
    }

    // 5. Apply output schema options (mode, description format)
    // This is async because it supports LLM-based description formatting
    const dataTransforms = this.options.dataTransforms;
    if (this.options.outputSchema || dataTransforms) {
      transformedTools = await Promise.all(
        transformedTools.map((tool) => this.applyOutputSchemaOptions(tool, dataTransforms)),
      );
    }

    // Convert OpenAPI tools to FrontMCP tools
    const documentCookies = cookieKeysOf(this.generator.getDocument?.());
    const tools = transformedTools.map((openapiTool) =>
      createOpenApiTool(openapiTool, this.options, this.logger, documentCookies),
    );

    return { tools };
  }

  /**
   * Initialize the OpenAPI tool generator from URL or spec
   * @private
   */
  /**
   * Resolve the `$ref` resolution policy with FrontMCP's secure defaults.
   *
   * SECURITY (GHSA-65h7-9wrw-629c): external `$ref` resolution is **disabled by
   * default** — an untrusted spec can otherwise smuggle SSRF via external refs.
   * Internal-only (`#/...`) refs and inline `spec:` are unaffected. Developers
   * who genuinely need external refs opt back in by setting
   * `loadOptions.refResolution` explicitly (and then own its allow/deny lists;
   * `mcp-from-openapi` ≥ 2.5.0 DNS-resolves and re-validates redirects).
   * @private
   */
  private resolveRefResolution(): NonNullable<OpenApiAdapterOptions['loadOptions']>['refResolution'] {
    return this.options.loadOptions?.refResolution ?? { allowedProtocols: [] };
  }

  /**
   * `generateOptions.filterFn`, and with `includeOperations` set, only the operations it names: the
   * generator lets an operation with no `operationId` through that list.
   */
  private operationFilter(): GenerateOptions['filterFn'] {
    const { includeOperations, filterFn } = this.options.generateOptions ?? {};
    if (!includeOperations) return filterFn;
    return (operation) =>
      operation.operationId !== undefined &&
      includeOperations.includes(operation.operationId) &&
      (filterFn?.(operation) ?? true);
  }

  /** A call needs an address: that of `baseUrl`, or of a server the document names for the operation. */
  private warnOfNoServer(tools: readonly McpOpenAPITool[]): void {
    if (this.options.baseUrl) return;
    const operations = tools
      .filter((tool) => !namesServer(tool))
      .map(({ metadata }) => `${metadata.method.toUpperCase()} ${metadata.path}`);
    if (operations.length > 0) this.warnOnce(noServerText(firstOf(operations)));
  }

  private async initializeGenerator(): Promise<OpenAPIToolGenerator> {
    // Every load option reaches the generator (overlays, secureDefaults, …); only the defaults below differ.
    const loadOptions = {
      ...this.options.loadOptions,
      baseUrl: this.options.baseUrl,
      validate: this.options.loadOptions?.validate ?? true,
      dereference: this.options.loadOptions?.dereference ?? true,
      // SECURITY: do not follow spec-URL redirects by default — a 3xx to an
      // internal target would otherwise be fetched. With mcp-from-openapi
      // ≥ 2.5.0 each hop is re-validated; opt in with loadOptions.followRedirects.
      followRedirects: this.options.loadOptions?.followRedirects ?? false,
      refResolution: this.resolveRefResolution(),
    };

    let generator: OpenAPIToolGenerator;
    if ('url' in this.options) {
      const { url } = this.options;
      const filePath = specFilePath(url);
      generator =
        filePath !== undefined
          ? await OpenAPIToolGenerator.fromFile(filePath, loadOptions)
          : await OpenAPIToolGenerator.fromURL(url, loadOptions).catch((error: unknown) => {
              throw withoutSpecAddress(error, url);
            });
    } else if ('spec' in this.options) {
      generator = await OpenAPIToolGenerator.fromJSON(this.options.spec, loadOptions);
    } else {
      throw new Error('Either url or spec must be provided in OpenApiAdapterOptions');
    }
    this.warnOfUnresolvedRefs(generator);
    return generator;
  }

  /**
   * External `$ref`s stay as they are under the default `refResolution` (no protocol allowed), and a tool
   * whose schema holds one describes nothing of it. Say so once, naming them and the option that resolves them.
   */
  private warnOfUnresolvedRefs(generator: OpenAPIToolGenerator): void {
    if (this.warnedUnresolvedRefs || this.options.loadOptions?.refResolution !== undefined) return;
    const refs = externalRefs(generator.getDocument?.());
    if (refs.length === 0) return;
    this.warnedUnresolvedRefs = true;
    const shown = refs.slice(0, 3).join(', ') + (refs.length > 3 ? `, and ${refs.length - 3} more` : '');
    this.logger.warn(
      `[OpenAPI Adapter: ${this.options.name}] The spec's external $refs stay unresolved (${shown}): ` +
        'external $ref resolution is off by default. Set loadOptions.refResolution to resolve them, e.g. ' +
        "{ allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] }, or ['file'] for files next to a " +
        'local spec you trust.',
    );
  }

  /**
   * The generator goes on without what it can't read: a keyword of a schema (`type: int`), or a `$ref` that leads to
   * nothing. Say where, but not what stands there: that text can be a value the log must not hold.
   */
  private warnOfSpecMistakes(generator: OpenAPIToolGenerator): void {
    const diagnostics = generator.getDiagnostics?.() ?? [];
    const warnings: { code: DiagnosticCode | DiagnosticCode[]; text: string }[] = [
      {
        code: 'INVALID_SCHEMA',
        text: 'The spec has mistakes in its schemas, so a tool can take a value that only the API refuses',
      },
      {
        code: 'UNRESOLVED_REFERENCE',
        text: 'The spec has $refs that are not resolved, so a tool can take any value there, miss an input, or not be made',
      },
      {
        code: DROPPED_OPERATION_CODES,
        text: 'The spec has operations that make no tool, for a reason written to the console',
      },
      {
        code: 'INVALID_SECURITY_REQUIREMENT',
        text: 'The spec has security requirements that cannot be read, so a tool is made without them, or not made',
      },
      {
        code: 'INVALID_SERVER_URL',
        text: 'The spec has server URLs with a query or a fragment, which no path can be added to: set baseUrl',
      },
      {
        code: 'PATH_FRAGMENT_IGNORED',
        text: "The spec has paths with a fragment ('#'), which a request never sends",
      },
      {
        code: 'INVALID_FIELD_TYPE',
        text: 'The spec has fields of another type than OpenAPI gives them, so a tool is made without them',
      },
    ];
    for (const { code, text } of warnings) {
      const codes: string[] = [code].flat();
      const places = diagnostics.flatMap((found) => (codes.includes(found.code) && found.path ? [found.path] : []));
      if (places.length === 0) continue;
      this.warnOnce(`${text} (${firstOf(places)}). Correct the document, or change it with loadOptions.overlays`);
    }
  }

  /**
   * An operation whose security scheme the document does not define is called without a credential. Of the options, only
   * the headers can add one: an `Authorization` of `additionalHeaders` does, and what another header holds isn't known.
   */
  private warnOfUndefinedSchemes(tools: McpOpenAPITool[], document: unknown): void {
    const headers = Object.entries(this.options.additionalHeaders ?? {}).filter(([, value]) => value);
    if (headers.some(([name]) => name.toLowerCase() === 'authorization')) return;
    const canAddOne = headers.length > 0 || this.options.headersMapper !== undefined;
    const schemes = [...operationsWithoutScheme(tools, document)];
    for (const [scheme, operations] of schemes.slice(0, 10)) {
      this.warnOnce(
        `The spec requires the security scheme '${escapeControlCharacters(shortened(scheme))}' and does not define it, so ` +
          `no option for credentials can fill it, and these operations are called without one` +
          `${canAddOne ? ', unless additionalHeaders or headersMapper add it' : ''} (${firstOf(operations)})`,
      );
    }
  }

  private warnOfBodiesSentAsJson(tools: McpOpenAPITool[]): void {
    const { additionalHeaders = {}, headersMapper } = this.options;
    const isTypeGiven =
      headersMapper !== undefined ||
      Object.keys(additionalHeaders).some((name) => name.toLowerCase() === 'content-type');
    const operations = operationsSentAsJson(tools, isTypeGiven);
    if (operations.length === 0) return;
    this.warnOnce(
      'The bodies of these operations are sent as application/json, though the spec gives them another media type ' +
        `(${firstOf(operations)}). Set another JSON type as the content-type with headersMapper, and give an API that ` +
        'takes only a form or a file a tool of its own',
    );
  }

  /** A warning about the document or the options, which every `fetch()` finds again: it is logged when it is new. */
  private warnOnce(text: string): void {
    const isNew = !this.warned.has(text) && !this.warnedNow.has(text);
    this.warnedNow.add(text);
    if (isNew) this.logger.warn(`[OpenAPI Adapter: ${this.options.name}] ${text}`);
  }

  /**
   * Apply description mode to generate description from summary/description
   * @private
   */
  private applyDescriptionMode(tool: McpOpenAPITool): McpOpenAPITool {
    const mode = this.options.descriptionMode || 'summaryOnly';
    const metadata = tool.metadata as unknown as Record<string, unknown>;
    const summary = metadata['operationSummary'] as string | undefined;
    const opDescription = metadata['operationDescription'] as string | undefined;
    const operationId = metadata['operationId'] as string | undefined;
    const method = metadata['method'] as string;
    const path = metadata['path'] as string;

    let description: string;

    switch (mode) {
      case 'descriptionOnly':
        description = opDescription || summary || `${method.toUpperCase()} ${path}`;
        break;
      case 'combined':
        if (summary && opDescription) {
          description = `${summary}\n\n${opDescription}`;
        } else {
          description = summary || opDescription || `${method.toUpperCase()} ${path}`;
        }
        break;
      case 'full': {
        const parts: string[] = [];
        if (summary) parts.push(summary);
        if (opDescription && opDescription !== summary) parts.push(opDescription);
        if (operationId) parts.push(`Operation: ${operationId}`);
        parts.push(`${method.toUpperCase()} ${path}`);
        description = parts.join('\n\n');
        break;
      }
      default:
        // 'summaryOnly' - use existing description
        return tool;
    }

    return {
      ...tool,
      description,
    };
  }

  /**
   * Look up a value in a perTool map by tool name, using own-property check.
   * @private
   */
  private resolvePerTool<T>(perTool: Record<string, T> | undefined, tool: McpOpenAPITool): T | undefined {
    if (!perTool) return undefined;
    if (Object.prototype.hasOwnProperty.call(perTool, tool.name)) return perTool[tool.name];
    return undefined;
  }

  /**
   * Collect tool transforms for a specific tool
   * @private
   */
  private collectToolTransforms(tool: McpOpenAPITool): ToolTransform {
    const result: ToolTransform = {};
    const opts = this.options.toolTransforms;
    if (!opts) return result;

    // 1. Apply global transforms
    if (opts.global) {
      Object.assign(result, opts.global);
      if (opts.global.annotations) {
        result.annotations = { ...opts.global.annotations };
      }
      if (opts.global.tags) {
        result.tags = [...opts.global.tags];
      }
      if (opts.global.examples) {
        result.examples = [...opts.global.examples];
      }
    }

    // 2. Apply per-tool transforms (override global)
    const perToolMatch = this.resolvePerTool(opts.perTool, tool);
    if (perToolMatch) {
      const perTool = perToolMatch;
      if (perTool.name) result.name = perTool.name;
      if (perTool.description) result.description = perTool.description;
      if (perTool.hideFromDiscovery !== undefined) result.hideFromDiscovery = perTool.hideFromDiscovery;
      if (perTool.ui) result.ui = perTool.ui;
      if (perTool.annotations) {
        result.annotations = { ...result.annotations, ...perTool.annotations };
      }
      if (perTool.tags) {
        result.tags = [...(result.tags || []), ...perTool.tags];
      }
      if (perTool.examples) {
        result.examples = [...(result.examples || []), ...perTool.examples];
      }
    }

    // 3. Apply generator-produced transforms (override per-tool)
    if (opts.generator) {
      const generated = opts.generator(tool);
      if (generated) {
        if (generated.name) result.name = generated.name;
        if (generated.description) result.description = generated.description;
        if (generated.hideFromDiscovery !== undefined) result.hideFromDiscovery = generated.hideFromDiscovery;
        if (generated.ui) result.ui = generated.ui;
        if (generated.annotations) {
          result.annotations = { ...result.annotations, ...generated.annotations };
        }
        if (generated.tags) {
          result.tags = [...(result.tags || []), ...generated.tags];
        }
        if (generated.examples) {
          result.examples = [...(result.examples || []), ...generated.examples];
        }
      }
    }

    return result;
  }

  /**
   * Apply tool transforms to an OpenAPI tool
   * @private
   */
  private applyToolTransforms(tool: McpOpenAPITool): McpOpenAPITool {
    const transforms = this.collectToolTransforms(tool);
    if (Object.keys(transforms).length === 0) return tool;

    let newName = tool.name;
    let newDescription = tool.description;

    // Apply name transform
    if (transforms.name) {
      newName = typeof transforms.name === 'function' ? transforms.name(tool.name, tool) : transforms.name;
    }

    // Apply description transform
    if (transforms.description) {
      newDescription =
        typeof transforms.description === 'function'
          ? transforms.description(tool.description, tool)
          : transforms.description;
    }

    this.logger.debug(`Applied tool transforms to '${tool.name}'`);

    const metadataRecord = tool.metadata as unknown as Record<string, unknown>;
    const existingAdapter = metadataRecord['adapter'] as Record<string, unknown> | undefined;
    return {
      ...tool,
      name: newName,
      description: newDescription,
      metadata: {
        ...tool.metadata,
        adapter: {
          ...(existingAdapter || {}),
          toolTransform: transforms,
        },
      },
    } as ExtendedMcpOpenAPITool;
  }

  /**
   * Collect the per-tool and generator-produced input transforms for a specific tool
   * @private
   */
  private collectToolInputTransforms(tool: McpOpenAPITool): InputTransform[] {
    const transforms: InputTransform[] = [];
    const opts = this.options.inputTransforms;
    if (!opts) return transforms;

    const perToolInputTransforms = this.resolvePerTool(opts.perTool, tool);
    if (perToolInputTransforms) {
      transforms.push(...perToolInputTransforms);
    }

    if (opts.generator) {
      transforms.push(...opts.generator(tool));
    }

    return transforms;
  }

  /**
   * Apply input transforms to an OpenAPI tool
   * - Removes transformed inputKeys from the inputSchema
   * - Stores transform metadata for runtime injection
   * @private
   */
  private applyInputTransforms(tool: McpOpenAPITool, global: readonly ToolInputTransform[]): McpOpenAPITool {
    const toolInputTransforms = this.collectToolInputTransforms(tool);
    const configured = [...global, ...toolInputTransforms];
    if (configured.length === 0) return tool;

    // Validate input keys against reserved keys (prototype pollution protection)
    for (const transform of configured) {
      if (RESERVED_KEYS.includes(transform.inputKey)) {
        throw new Error(
          `Invalid inputKey '${transform.inputKey}' in tool '${tool.name}': ` +
            `reserved keys (${RESERVED_KEYS.join(', ')}) cannot be used`,
        );
      }
    }

    const inputKeysNotInTool = new Set(
      toolInputTransforms.map((transform) => transform.inputKey).filter((inputKey) => !takesValue(tool, inputKey)),
    );
    for (const inputKey of inputKeysNotInTool) {
      this.logger.warn(
        transformWithoutInputWarning(
          this.options.name,
          `tool '${shortened(tool.name)}' has no input '${shortened(inputKey)}'`,
        ),
      );
    }

    const transforms = transformsOfTool(tool, configured);
    this.logger.debug(`Applied ${transforms.length} input transforms to tool '${tool.name}'`);

    const metadataRecord = tool.metadata as unknown as Record<string, unknown>;
    const existingAdapter = metadataRecord['adapter'] as Record<string, unknown> | undefined;
    return {
      ...tool,
      inputSchema: schemaWithoutInjected(tool, transforms),
      // Store transforms in metadata for runtime use
      metadata: {
        ...tool.metadata,
        adapter: {
          ...(existingAdapter || {}),
          inputTransforms: transforms,
        },
      },
    } as ExtendedMcpOpenAPITool;
  }

  /**
   * Warn once per key about a global input transform whose inputKey is an input of no tool: its value is never sent.
   * @private
   */
  private warnAboutGlobalTransformsWithoutInput(tools: McpOpenAPITool[]): void {
    const globalInputKeys = new Set(
      (this.options.inputTransforms?.global ?? []).map((transform) => transform.inputKey),
    );
    for (const inputKey of globalInputKeys) {
      if (!tools.some((tool) => takesValue(tool, inputKey))) {
        this.logger.warn(
          transformWithoutInputWarning(this.options.name, `no tool has an input '${shortened(inputKey)}'`),
        );
      }
    }
  }

  /** Say at startup what a host has to know of the names in a request. */
  private warnOf(lines: string[]): void {
    for (const line of lines) this.warnOnce(line);
  }

  /**
   * Filter security schemes in tool input to the ones named for it (`securitySchemesInInput`, or an
   * `includeSecurityInInput` list). Removes security inputs that should be resolved from context
   * instead of user input.
   * @private
   */
  private filterSecuritySchemes(tool: McpOpenAPITool, allowedSchemes: ReadonlySet<string>): McpOpenAPITool {
    if (allowedSchemes.size === 0) return tool;

    // Find security mappers that should NOT be in input (resolved from context)
    const schemesToRemove = new Set<string>();
    const inputKeysToRemove = new Set<string>();

    for (const mapper of tool.mapper) {
      if (mapper.security?.scheme && !allowedSchemes.has(mapper.security.scheme)) {
        schemesToRemove.add(mapper.security.scheme);
        inputKeysToRemove.add(mapper.inputKey);
      }
    }

    if (inputKeysToRemove.size === 0) return tool;

    this.logger.debug(
      `[${tool.name}] Filtered security schemes from input: ${Array.from(schemesToRemove).join(', ')}. ` +
        `Kept in input: ${
          Array.from(allowedSchemes)
            .filter((s) => !schemesToRemove.has(s))
            .join(', ') || 'none'
        }`,
    );

    const metadataRecord = tool.metadata as unknown as Record<string, unknown>;
    const existingAdapter = metadataRecord['adapter'] as Record<string, unknown> | undefined;
    return {
      ...tool,
      inputSchema: withoutInputs(tool, inputKeysToRemove),
      // Store which security schemes are in input vs context for later resolution
      metadata: {
        ...tool.metadata,
        adapter: {
          ...(existingAdapter || {}),
          securitySchemesInInput: Array.from(allowedSchemes),
          securitySchemesFromContext: Array.from(schemesToRemove),
        },
      },
    } as ExtendedMcpOpenAPITool;
  }

  /**
   * Apply schema transforms to an OpenAPI tool.
   * Modifies input and output schema definitions.
   * @private
   */
  private applySchemaTransforms(tool: McpOpenAPITool): McpOpenAPITool {
    const opts = this.options.schemaTransforms;
    if (!opts) return tool;

    const ctx: SchemaTransformContext = {
      tool,
      adapterOptions: this.options,
    };

    let newInputSchema = tool.inputSchema as JsonSchemaType;
    let newOutputSchema = tool.outputSchema as JsonSchemaType | undefined;

    // 1. Apply input schema transforms
    const inputTransform = this.collectInputSchemaTransform(tool);
    // Only a schema that can hold `$ref`s has no cycles, and only there it matters who gave it
    const textOf = (schema: unknown) => (this.options.loadOptions?.dereference === false ? JSON.stringify(schema) : '');
    const textBefore = inputTransform ? textOf(newInputSchema) : '';
    if (inputTransform) newInputSchema = inputTransform(newInputSchema, ctx);
    const isInputSchemaGiven =
      newInputSchema !== tool.inputSchema || (inputTransform !== undefined && textOf(newInputSchema) !== textBefore);

    // 2. Apply output schema transforms
    if (opts.output) {
      const outputTransform = this.collectOutputSchemaTransform(tool);
      if (outputTransform) {
        newOutputSchema = outputTransform(newOutputSchema, ctx);
      }
    }

    // If nothing changed, return original tool
    if (!isInputSchemaGiven && newOutputSchema === tool.outputSchema) {
      return tool;
    }

    this.logger.debug(`Applied schema transforms to '${tool.name}'`);

    return {
      ...tool,
      inputSchema: newInputSchema,
      outputSchema: newOutputSchema,
      metadata: {
        ...tool.metadata,
        adapter: {
          ...(tool.metadata as ExtendedToolMetadata).adapter,
          isInputSchemaGiven,
        },
      },
    } as ExtendedMcpOpenAPITool;
  }

  /**
   * Collect input schema transform for a specific tool.
   * @private
   */
  private collectInputSchemaTransform(tool: McpOpenAPITool): SchemaTransformFn<JsonSchemaType> | undefined {
    const opts = this.options.schemaTransforms?.input;
    if (!opts) return undefined;

    // Priority: generator > perTool > global
    if (opts.generator) {
      const generated = opts.generator(tool);
      if (generated) return generated;
    }

    const perToolInputSchema = this.resolvePerTool(opts.perTool, tool);
    if (perToolInputSchema) {
      return perToolInputSchema;
    }

    return opts.global;
  }

  /**
   * Collect output schema transform for a specific tool.
   * @private
   */
  private collectOutputSchemaTransform(
    tool: McpOpenAPITool,
  ): SchemaTransformFn<JsonSchemaType | undefined> | undefined {
    const opts = this.options.schemaTransforms?.output;
    if (!opts) return undefined;

    // Priority: generator > perTool > global
    if (opts.generator) {
      const generated = opts.generator(tool);
      if (generated) return generated;
    }

    const perToolOutputSchema = this.resolvePerTool(opts.perTool, tool);
    if (perToolOutputSchema) {
      return perToolOutputSchema;
    }

    return opts.global;
  }

  /**
   * Apply output schema options to an OpenAPI tool.
   * Handles output schema mode and async description formatting.
   * @private
   */
  private async applyOutputSchemaOptions(
    tool: McpOpenAPITool,
    dataTransforms?: import('./openapi.types').DataTransformOptions,
  ): Promise<McpOpenAPITool> {
    const outputSchemaOpts = this.options.outputSchema;

    let newDescription = tool.description;
    let newOutputSchema = tool.outputSchema as JsonSchemaType | undefined;
    const mode = outputSchemaOpts?.mode ?? 'definition';

    // 1. Apply output schema to description if mode is 'description' or 'both'
    if (newOutputSchema && (mode === 'description' || mode === 'both')) {
      const descriptionFormat = outputSchemaOpts?.descriptionFormat ?? 'summary';
      const formatter = outputSchemaOpts?.descriptionFormatter;

      const formatterCtx: SchemaDescriptionContext = {
        tool,
        adapterOptions: this.options,
        originalDescription: tool.description,
      };

      let schemaText: string;
      if (formatter) {
        // Custom formatter (can be async for LLM-based generation)
        schemaText = await Promise.resolve(formatter(newOutputSchema, formatterCtx));
      } else {
        // Built-in formatters
        schemaText = this.formatSchemaForDescription(newOutputSchema, descriptionFormat);
      }

      newDescription = tool.description + schemaText;
    }

    // 2. Remove output schema from definition if mode is 'description'
    if (mode === 'description') {
      newOutputSchema = undefined;
    }

    // 3. Apply pre-tool transforms from dataTransforms (for backward compatibility)
    const preTransform = this.collectPreToolTransformsFromDataTransforms(tool, dataTransforms);
    if (preTransform) {
      const ctx: PreToolTransformContext = {
        tool,
        adapterOptions: this.options,
      };

      if (preTransform.transformSchema) {
        newOutputSchema = preTransform.transformSchema(newOutputSchema, ctx);
      }

      if (preTransform.transformDescription) {
        newDescription = preTransform.transformDescription(newDescription, newOutputSchema, ctx);
      }
    }

    // 4. Collect post-tool transform for runtime use
    const postTransform = this.collectPostToolTransformsFromDataTransforms(tool, dataTransforms);

    // If nothing changed, return original tool
    if (newDescription === tool.description && newOutputSchema === tool.outputSchema && !postTransform) {
      return tool;
    }

    this.logger.debug(`Applied output schema options to '${tool.name}' (mode: ${mode})`);

    const metadataRecord = tool.metadata as unknown as Record<string, unknown>;
    const existingAdapter = metadataRecord['adapter'] as Record<string, unknown> | undefined;
    return {
      ...tool,
      description: newDescription,
      outputSchema: newOutputSchema,
      metadata: {
        ...tool.metadata,
        adapter: {
          ...(existingAdapter || {}),
          ...(postTransform && { postToolTransform: postTransform }),
        },
      },
    } as ExtendedMcpOpenAPITool;
  }

  /**
   * Format schema for description based on mode.
   * @private
   */
  private formatSchemaForDescription(
    schema: JsonSchemaType,
    mode: import('./openapi.types').SchemaDescriptionMode,
  ): string {
    switch (mode) {
      case 'jsonSchema':
        return `\n\n## Output Schema\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\``;

      case 'summary':
        return `\n\n## Returns\n${this.formatSchemaAsSummary(schema)}`;

      default:
        return `\n\n## Returns\n${this.formatSchemaAsSummary(schema)}`;
    }
  }

  /**
   * Collect pre-tool transforms from dataTransforms options.
   * @private
   */
  private collectPreToolTransformsFromDataTransforms(
    tool: McpOpenAPITool,
    dataTransforms?: import('./openapi.types').DataTransformOptions,
  ): PreToolTransform | undefined {
    const opts = dataTransforms?.preToolTransforms;
    if (!opts) return undefined;

    let result: PreToolTransform | undefined;

    // 1. Apply global transform
    if (opts.global) {
      result = { ...opts.global };
    }

    // 2. Apply per-tool transform (override)
    const perToolPre = this.resolvePerTool(opts.perTool, tool);
    if (perToolPre) {
      result = { ...result, ...perToolPre };
    }

    // 3. Apply generator transform (override)
    if (opts.generator) {
      const generated = opts.generator(tool);
      if (generated) {
        result = { ...result, ...generated };
      }
    }

    return result;
  }

  /**
   * Collect post-tool transforms from dataTransforms options.
   * @private
   */
  private collectPostToolTransformsFromDataTransforms(
    tool: McpOpenAPITool,
    dataTransforms?: import('./openapi.types').DataTransformOptions,
  ): PostToolTransform | undefined {
    const opts = dataTransforms?.postToolTransforms;
    if (!opts) return undefined;

    let result: PostToolTransform | undefined;

    // 1. Apply global transform
    if (opts.global) {
      result = { ...opts.global };
    }

    // 2. Apply per-tool transform (override)
    const perToolPost = this.resolvePerTool(opts.perTool, tool);
    if (perToolPost) {
      result = result
        ? {
            transform: perToolPost.transform,
            filter: perToolPost.filter ?? result.filter,
          }
        : perToolPost;
    }

    // 3. Apply generator transform (override)
    if (opts.generator) {
      const generated = opts.generator(tool);
      if (generated) {
        result = result
          ? {
              transform: generated.transform,
              filter: generated.filter ?? result.filter,
            }
          : generated;
      }
    }

    return result;
  }

  /**
   * Format JSON Schema as human-readable summary.
   * @private
   */
  private formatSchemaAsSummary(schema: JsonSchemaType): string {
    const lines: string[] = [];

    if (schema.type === 'object' && schema.properties) {
      const required = new Set(schema.required || []);

      for (const [name, propSchema] of Object.entries(schema.properties)) {
        const isRequired = required.has(name);
        const typeStr = this.getSchemaTypeString(propSchema);
        const desc = propSchema.description ? ` - ${propSchema.description}` : '';
        const reqStr = isRequired ? ' (required)' : ' (optional)';
        lines.push(`- **${name}**: ${typeStr}${reqStr}${desc}`);
      }
    } else if (schema.type === 'array' && schema.items) {
      const itemType = this.getSchemaTypeString(schema.items);
      lines.push(`Array of ${itemType}`);
    } else {
      lines.push(this.getSchemaTypeString(schema));
    }

    return lines.join('\n');
  }

  /**
   * Get human-readable type string from JSON Schema.
   * @private
   */
  private getSchemaTypeString(schema: JsonSchemaType): string {
    if (schema.type === 'array') {
      return schema.items ? `${this.getSchemaTypeString(schema.items)}[]` : 'array';
    }
    if (schema.type === 'object') {
      return schema.title || 'object';
    }
    if (Array.isArray(schema.type)) {
      return schema.type.join(' | ');
    }
    return (schema.type as string) || 'any';
  }

  // ============================================================================
  // Polling Lifecycle
  // ============================================================================

  /**
   * Register a callback for when the adapter's tools are updated via polling.
   * Returns an unsubscribe function.
   */
  onUpdate(callback: (response: FrontMcpAdapterResponse) => void): () => void {
    this.updateCallbacks.add(callback);
    return () => {
      this.updateCallbacks.delete(callback);
    };
  }

  /**
   * Start polling for spec changes.
   * Creates the poller and on spec change, re-runs fetch() and calls the update callback.
   * Rebuilds are serialized via a Promise chain to prevent races.
   */
  startPolling(): void {
    if (this.poller) return;

    const polling = this.options.polling;
    if (!polling?.enabled || !('url' in this.options)) return;

    const runsBetweenRequests = 'Deno' in globalThis || 'Bun' in globalThis;
    if (isEdgeRuntime() && !runsBetweenRequests) {
      this.logger.warn(
        '`polling` does not run on an edge runtime such as Cloudflare Workers, where nothing runs between requests. ' +
          'The OpenAPI document is read when the server starts in an isolate: isolates that start later see a change, and a new deploy reads it again.',
      );
      return;
    }

    // SECURITY (GHSA-65h7-9wrw-629c): poller re-fetches the same URL, so carry fromURL()'s SSRF policy.
    const pollingOptions: typeof polling = {
      ...polling,
      ssrf: normalizeSsrfOptions(this.resolveRefResolution()),
      followRedirects: this.options.loadOptions?.followRedirects ?? false,
    };

    this.poller = new OpenApiSpecPoller(this.options.url, pollingOptions, {
      onChanged: (_spec: string, _hash: string) => {
        // Serialize rebuilds to prevent races
        this.rebuildChain = this.rebuildChain.then(async () => {
          const previousGenerator = this.generator;
          try {
            // Force re-init of generator
            this.generator = undefined;
            const response = await this.fetch();
            this.updateCallbacks.forEach((cb) => cb(response));
            this.logger.info('OpenAPI spec updated, tools rebuilt');
          } catch (error) {
            this.generator = previousGenerator;
            this.logger.error(`Failed to rebuild tools after spec change: ${(error as Error).message}`);
          }
        });
      },
      onError: (error: Error) => {
        this.logger.warn(`OpenAPI spec poll error: ${error.message}`);
      },
      onUnhealthy: (failures: number) => {
        this.logger.error(`OpenAPI spec poller unhealthy after ${failures} consecutive failures`);
      },
      onRecovered: () => {
        this.logger.info('OpenAPI spec poller recovered');
      },
    });

    this.poller.start();
    this.logger.info(`Started polling OpenAPI spec at ${this.options.polling?.intervalMs ?? 60000}ms intervals`);
  }

  /**
   * Stop polling for spec changes.
   */
  stopPolling(): void {
    if (this.poller) {
      this.poller.dispose();
      this.poller = null;
      this.logger.info('Stopped polling OpenAPI spec');
    }
  }
}
