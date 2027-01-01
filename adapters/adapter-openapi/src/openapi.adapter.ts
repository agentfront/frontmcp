import {
  LoadError,
  normalizeSsrfOptions,
  type DiagnosticCode,
  type GenerateOptions,
  type McpOpenAPITool,
  type OpenAPIToolGenerator,
} from 'mcp-from-openapi';
import { STANDARD_METHODS, toStandardMethod, type StandardMethod } from 'openapi-spec';

import { Adapter, DynamicAdapter, type FrontMcpAdapterResponse, type FrontMcpLogger } from '@frontmcp/sdk';
import { escapeControlCharacters, withShownAddress } from '@frontmcp/utils';

import {
  externalRefs,
  loadDocument,
  loadDocumentFromFile,
  loadDocumentFromUrl,
  withLoadDefaults,
} from './document-loader';
import { OpenApiSpecPoller } from './openapi-spec-poller';
import { HIGHEST_CHECK_STEPS, MAX_CHECK_STEPS } from './openapi.check-work';
import { assertServersNamed } from './openapi.document-servers';
import { withoutReservedInputs } from './openapi.header-names';
import {
  linesOfPlaces,
  placesOf,
  schemaWithoutInjected,
  shortened,
  transformsOfTool,
  withCredentialsMarked,
  withoutInputs,
} from './openapi.injected-inputs';
import type { ToolInputTransform } from './openapi.injected-places';
import { outputSchemaOf } from './openapi.output-schema';
import { baseUrlProblem, withoutUserInfo } from './openapi.request-url';
import { HIGHEST_TOTAL_SCHEMA_NODES, MAX_SCHEMA_PARTS } from './openapi.schema-check';
import { InputSchemaChecks } from './openapi.schema-parts';
import {
  cookieKeysOf,
  formatMissingSecurityMappingsError,
  inputSecuritySchemes,
  operationsWithoutScheme,
  validateSecurityConfiguration,
} from './openapi.security';
import { linesOfSharedNames } from './openapi.shared-names';
import { createOpenApiTool, readInputChecks } from './openapi.tool';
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

/** Whether a server that decodes a path, or merges its slashes, reads another path than the text has. */
function isUnclearPath(key: string): boolean {
  // The query and the fragment of a path key are no part of its path, and the name in braces is not sent
  const path = key.replace(/\{[^{}]*\}/g, '{}').split(/[?#]/, 1)[0];
  return /\/\/|\\|%2f|%5c/i.test(path);
}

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

/** The first ten of a list of places or operations, and how many more there are, for a warning. */
function firstOf(list: string[]): string {
  const more = list.length > 10 ? `, and ${list.length - 10} more` : '';
  return escapeControlCharacters(list.slice(0, 10).join(', ')) + more;
}

/** Reserved keys that cannot be used as inputKey (prototype pollution protection) */
const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];

/** `includeMethods` / `excludeMethods` in lower case, as the generator compares them; an unknown method is refused. */
function normalizeMethods(
  adapterName: string,
  optionName: 'includeMethods' | 'excludeMethods',
  methods: readonly string[] | undefined,
): StandardMethod[] | undefined {
  return methods?.map((method) => {
    const standardMethod = toStandardMethod(method);
    if (!standardMethod) {
      throw new Error(
        `[OpenAPI Adapter: ${adapterName}] generateOptions.${optionName} lists "${method}", which is not an HTTP ` +
          `method; use one of ${STANDARD_METHODS.join(', ')}. Filter an additionalOperations method (OpenAPI 3.2) ` +
          `by operation id, with includeOperations or excludeOperations.`,
      );
    }
    return standardMethod;
  });
}

/**
 * Whether the tool's request has a place for a value injected for `inputKey`. One where a credential goes before the
 * value counts: a line of its own names it.
 */
function takesValue(tool: McpOpenAPITool, inputKey: string): boolean {
  const places = placesOf(tool, inputKey);
  return places.some(({ fill, isNamed, isOfCredential }) => isNamed && (fill !== 'never' || isOfCredential));
}

function transformWithoutInputWarning(finding: string): string {
  return escapeControlCharacters(
    `inputTransforms: ${finding}, so the value injected for it is not sent. ` +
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
  /** What the last `fetch()` warned of: the next one says only what is new. */
  private warned: ReadonlySet<string> = new Set();
  private warnedNow = new Set<string>();
  public options: OpenApiAdapterOptions;
  private poller: OpenApiSpecPoller | null = null;
  private updateCallbacks = new Set<(response: FrontMcpAdapterResponse) => void>();
  private rebuildChain: Promise<void> = Promise.resolve();
  private readonly methodFilters: {
    includeMethods: StandardMethod[] | undefined;
    excludeMethods: StandardMethod[] | undefined;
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

    // An empty baseUrl leaves the requests to the servers of the document
    const problem = options.baseUrl ? baseUrlProblem(options.baseUrl) : undefined;
    if (problem) throw new Error(`[OpenAPI Adapter: ${options.name}] baseUrl ${problem}.`);

    const { maxCheckSteps = MAX_CHECK_STEPS } = options;
    if (!Number.isInteger(maxCheckSteps) || maxCheckSteps < 1 || maxCheckSteps > HIGHEST_CHECK_STEPS) {
      throw new Error(
        `[OpenAPI Adapter: ${options.name}] maxCheckSteps must be a whole number from 1 to ${HIGHEST_CHECK_STEPS}.`,
      );
    }

    const { maxTotalSchemaNodes = MAX_SCHEMA_PARTS } = options.generateOptions ?? {};
    if (
      !Number.isInteger(maxTotalSchemaNodes) ||
      maxTotalSchemaNodes < 1 ||
      maxTotalSchemaNodes > HIGHEST_TOTAL_SCHEMA_NODES
    ) {
      throw new Error(
        `[OpenAPI Adapter: ${options.name}] generateOptions.maxTotalSchemaNodes must be a whole number from 1 to ` +
          `${HIGHEST_TOTAL_SCHEMA_NODES}.`,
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
    const chosen = new Map<string, Set<string>>();
    const unclearPaths = new Set<string>();
    let openapiTools = await this.generator.generateTools({
      ...generateOptions,
      ...this.methodFilters,
      filterFn: this.operationFilter(chosen, unclearPaths),
      preferredStatusCodes: generateOptions?.preferredStatusCodes ?? [200, 201, 202, 204],
      includeDeprecated: generateOptions?.includeDeprecated ?? false,
      includeAllResponses: generateOptions?.includeAllResponses ?? true,
      includeSecurityInInput,
    });
    this.warnedNow = new Set();
    this.warnOfSpecMistakes(this.generator);
    this.warnOfUnclearPaths(unclearPaths);
    openapiTools = this.withoutRepeatedIds(openapiTools, chosen).map(withoutReservedInputs);
    this.warnOfUndefinedSchemes(openapiTools, this.generator.getDocument?.());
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

    assertServersNamed(openapiTools, this.options);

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

    for (const line of linesOfSharedNames(openapiTools, transformedTools, this.options)) this.warnOnce(line);

    // 3. Apply input transforms (hide inputs, inject values at runtime)
    if (this.options.inputTransforms) {
      const toolsWithEveryInput = transformedTools;
      const global = withCredentialsMarked(toolsWithEveryInput, this.options.inputTransforms.global ?? []);
      transformedTools = transformedTools.map((tool) => this.applyInputTransforms(tool, global));
      this.warnAboutGlobalTransformsWithoutInput(toolsWithEveryInput);
      this.warnOfPlaces(transformedTools);
    }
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
    // All input schemas are read before the first one is compiled: what they have in common is compiled once
    const schemaChecks = new InputSchemaChecks(generateOptions?.maxTotalSchemaNodes, this.options.maxCheckSteps);
    const inputChecks = transformedTools.map((tool) => readInputChecks(tool, this.options, schemaChecks));
    const tools = transformedTools.map((openapiTool, index) =>
      createOpenApiTool(openapiTool, this.options, this.logger, documentCookies, inputChecks[index]),
    );

    return { tools };
  }

  /**
   * `generateOptions.filterFn`, and with `includeOperations` set, only the operations it names: the
   * generator lets an operation with no `operationId` through that list. With `includePaths` or `excludePaths` set,
   * only operations whose path every server reads as it is written.
   *
   * @param chosen - Gets the operations each id of `includeOperations` stands for, after every other filter
   * @param unclearPaths - Gets the paths that are left out because a server can read another one in them
   */
  private operationFilter(chosen: Map<string, Set<string>>, unclearPaths: Set<string>): GenerateOptions['filterFn'] {
    const { includeOperations, includePaths, excludePaths, filterFn } = this.options.generateOptions ?? {};
    if (!includeOperations && !includePaths && !excludePaths) return filterFn;
    return (operation) => {
      const { operationId, method, path } = operation;
      if ((includePaths || excludePaths) && isUnclearPath(path)) {
        unclearPaths.add(path);
        return false;
      }
      if (!includeOperations) return filterFn?.(operation) ?? true;
      if (operationId === undefined || !includeOperations.includes(operationId)) return false;
      if (filterFn?.(operation) === false) return false;
      chosen.set(operationId, (chosen.get(operationId) ?? new Set()).add(`${method.toUpperCase()} ${path}`));
      return true;
    };
  }

  private warnOfUnclearPaths(paths: ReadonlySet<string>): void {
    if (paths.size === 0) return;
    const shown = firstOf([...paths].map(shortened));
    this.warnOnce(
      'includePaths and excludePaths make no tool of a path with an encoded slash, a backslash or an empty segment, ' +
        `which a server can read as another path (${shown}): choose the operation with includeOperations, excludeTags or ` +
        'filterFn instead, or write the path another way with an overlay',
    );
  }

  /** The tools without those of an id in `includeOperations` that several operations have: it names none of them. */
  private withoutRepeatedIds(tools: McpOpenAPITool[], chosen: ReadonlyMap<string, Set<string>>): McpOpenAPITool[] {
    const repeated = new Map([...chosen].filter(([, operations]) => operations.size > 1));
    if (repeated.size === 0) return tools;
    for (const [operationId, operations] of [...repeated].slice(0, 10)) {
      this.warnOnce(
        `The spec gives the operationId '${escapeControlCharacters(shortened(operationId))}' of includeOperations to ` +
          `${operations.size} operations, so none of them makes a tool (${firstOf([...operations])}): choose one of them ` +
          'with includePaths, includeMethods or filterFn, or give each an operationId of its own with an overlay',
      );
    }
    if (repeated.size > 10) {
      this.warnOnce(`The spec repeats ${repeated.size - 10} more ids of includeOperations, which make no tool`);
    }
    return tools.filter(({ metadata }) => metadata.operationId === undefined || !repeated.has(metadata.operationId));
  }

  /** Load the document of the `url` or `spec` option. */
  private async initializeGenerator(): Promise<OpenAPIToolGenerator> {
    // Every load option reaches the generator (overlays, secureDefaults, …), with the defaults of the document loader
    const loadOptions = { ...this.options.loadOptions, baseUrl: this.options.baseUrl };

    let generator: OpenAPIToolGenerator;
    if ('url' in this.options) {
      const { url } = this.options;
      const filePath = specFilePath(url);
      generator =
        filePath !== undefined
          ? await loadDocumentFromFile(filePath, loadOptions)
          : await loadDocumentFromUrl(url, loadOptions).catch((error: unknown) => {
              throw withoutSpecAddress(error, url);
            });
    } else if ('spec' in this.options) {
      generator = await loadDocument(this.options.spec, loadOptions);
    } else {
      throw new Error('Either url or spec must be provided in OpenApiAdapterOptions');
    }
    this.warnOfUnresolvedRefs(generator);
    return generator;
  }

  /**
   * External `$ref`s stay as they are unless `refResolution.allowedProtocols` names a protocol for them, and a tool
   * whose schema holds one describes nothing of it. Say so once, naming them and the option that resolves them.
   */
  private warnOfUnresolvedRefs(generator: OpenAPIToolGenerator): void {
    if (this.warnedUnresolvedRefs || this.options.loadOptions?.refResolution?.allowedProtocols) return;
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
   * The generator goes on without what it can't read: a keyword of a schema (`type: int`), a `$ref` that leads to
   * nothing, or a summary that is no text. Say where, but not what stands there: that text can be a value the log must not hold.
   */
  private warnOfSpecMistakes(generator: OpenAPIToolGenerator): void {
    const diagnostics = generator.getDiagnostics?.() ?? [];
    const warnings: { code: DiagnosticCode | DiagnosticCode[]; text: string }[] = [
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
        code: 'INVALID_SCHEMA',
        text: 'The spec has mistakes in its schemas, so a tool can take a value that only the API refuses',
      },
      {
        code: 'UNRESOLVED_REFERENCE',
        text: 'The spec has $refs that are not resolved, so a tool can take any value there, miss an input, or not be made',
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
      this.warnOnce(`${text} (${firstOf(places)})`);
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
      const count = operations.length === 1 ? '1 operation' : `${operations.length} operations`;
      this.warnOnce(
        `The spec requires the security scheme '${escapeControlCharacters(withoutUserInfo(scheme))}' and does not ` +
          `define it, so staticAuth, authProviderMapper and securityResolver cannot fill it, and calls of ${count} ` +
          `are sent without a credential${canAddOne ? ', unless additionalHeaders or headersMapper add one' : ''} (${firstOf(operations)})`,
      );
    }
    if (schemes.length > 10) {
      this.warnOnce(`The spec requires ${schemes.length - 10} more security schemes it does not define`);
    }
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
      for (const transform of opts.generator(tool)) transforms.push(transform);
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
      this.warnOnce(
        transformWithoutInputWarning(`tool '${shortened(tool.name)}' has no input '${shortened(inputKey)}'`),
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
        this.warnOnce(transformWithoutInputWarning(`no tool has an input '${shortened(inputKey)}'`));
      }
    }
  }

  /** Say where the injected values go, when that is not the input a transform names alone. */
  private warnOfPlaces(tools: McpOpenAPITool[]): void {
    for (const line of linesOfPlaces(tools)) this.warnOnce(line);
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
    if (inputTransform) {
      newInputSchema = inputTransform(newInputSchema, ctx);
    }

    // 2. Apply output schema transforms
    if (opts.output) {
      const outputTransform = this.collectOutputSchemaTransform(tool);
      if (outputTransform) {
        newOutputSchema = outputTransform(newOutputSchema, ctx);
      }
    }

    // If nothing changed, return original tool. An input transform can change the schema that it is given, and return it
    if (!inputTransform && newOutputSchema === tool.outputSchema) {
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
          isInputSchemaGiven: inputTransform !== undefined,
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

    // SECURITY (GHSA-65h7-9wrw-629c): poller re-fetches the same URL, so carry fromURL()'s SSRF policy.
    const { refResolution, followRedirects } = withLoadDefaults(this.options.loadOptions);
    const pollingOptions: typeof polling = {
      ...polling,
      ssrf: normalizeSsrfOptions(refResolution),
      followRedirects,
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
