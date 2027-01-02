import { type McpOpenAPITool, type ResolvedSecurity } from 'mcp-from-openapi';

import { z, type JSONSchema } from '@frontmcp/lazy-zod';
import { answerDataOf, InvalidInputError, tool, type FrontMcpLogger } from '@frontmcp/sdk';
import { escapeControlCharacters, isRedirectResponse, redactSentCredentials } from '@frontmcp/utils';

import { MAX_CHECK_STEPS, MOST_PROPERTIES } from './openapi.check-work';
import { fetchOfServer } from './openapi.document-servers';
import { OpenApiRedirectNotFollowedError, OpenApiUpstreamError } from './openapi.errors';
import { validateFrontMcpExtension, type ValidatedFrontMcpExtension } from './openapi.frontmcp-schema';
import {
  assertNoneRefused,
  setInjected,
  shortened,
  takenNames,
  withObjectDefaults,
  withoutInjected,
  type InjectedValue,
  type TakenNames,
} from './openapi.injected-inputs';
import { placesOfTransform } from './openapi.injected-places';
import { textOfProblems } from './openapi.problem-text';
import { buildRequestHead } from './openapi.request';
import { encodeBody, withBody } from './openapi.request-body';
import { requestErrorOf, urlForLogs } from './openapi.request-url';
import { checkValue } from './openapi.schema-check';
import { InputSchemaChecks, type SharedSchemaCheck } from './openapi.schema-parts';
import { firstCompleteRequest, isInputScheme, placeCredentials } from './openapi.security';
import { serverCredentialTexts } from './openapi.sent-credentials';
import type {
  ExtendedToolMetadata,
  InputTransform,
  InputTransformContext,
  OpenApiAdapterOptions,
  PostToolTransformContext,
} from './openapi.types';
import { applyAdditionalHeaders, parseResponse } from './openapi.utils';

/** JSON Schema type from Zod v4 */
type JsonSchema = JSONSchema.JSONSchema;

/** The checks of a tool's input schema, which are compiled when the first one of the document is taken. */
export interface ToolInputChecks {
  /** The input schema as the tool lists it. */
  listed: () => SharedSchemaCheck;
  /** The schema that the arguments of a call are checked against. */
  ofArguments: () => SharedSchemaCheck;
}

/**
 * Reads the input schema of a tool.
 *
 * @param checks - Shared by all tools of a document
 * @throws SchemaPartsError when the schemas of the document have too many parts
 */
export function readInputChecks(
  openapiTool: McpOpenAPITool,
  options: OpenApiAdapterOptions,
  checks: InputSchemaChecks,
): ToolInputChecks {
  const { adapter } = openapiTool.metadata as ExtendedToolMetadata;
  // With the references of the document kept, its `#` is not the input schema of the tool, unless an option gives that
  const isWhole = options.loadOptions?.dereference !== false || adapter?.isInputSchemaGiven === true;
  return {
    listed: checks.read(openapiTool.inputSchema),
    ofArguments: checks.read(withoutRequiredCredentials(openapiTool), { isWhole, change: relaxSchema }),
  };
}

/**
 * Create a FrontMCP tool from an OpenAPI tool definition
 *
 * @param openapiTool - OpenAPI tool with mapper
 * @param options - Adapter options
 * @param logger - Logger instance
 * @param documentCookies - The cookie names of the API key schemes in the document
 * @param inputChecks - The checks of its input schema, read with those of the other tools of the document
 * @returns FrontMCP tool
 */
export function createOpenApiTool(
  openapiTool: McpOpenAPITool,
  options: OpenApiAdapterOptions,
  logger: FrontMcpLogger,
  documentCookies?: ReadonlySet<string>,
  inputChecks: ToolInputChecks = readInputChecks(
    openapiTool,
    options,
    new InputSchemaChecks(undefined, options.maxCheckSteps),
  ),
) {
  // Cast metadata to extended type (includes adapter-added fields)
  const metadata = openapiTool.metadata as ExtendedToolMetadata;

  // Get transforms stored in metadata by adapter
  const inputTransforms = metadata.adapter?.inputTransforms ?? [];
  const toolTransform = metadata.adapter?.toolTransform ?? {};
  const postToolTransform = metadata.adapter?.postToolTransform;
  const injectedPlaces = inputTransforms.flatMap(placesOfTransform);

  // Validate and parse x-frontmcp extension from OpenAPI spec
  const frontmcpValidation = validateFrontMcpExtension(metadata.frontmcp, openapiTool.name, logger);
  const frontmcpExt: ValidatedFrontMcpExtension | null = frontmcpValidation.data;

  // Convert JSON Schema to Zod schema for input validation
  const schemaResult = getZodSchemaFromJsonSchema(openapiTool, inputChecks, logger);
  const argumentCheck = schemaResult.conversionFailed
    ? undefined
    : getArgumentCheck(openapiTool, inputChecks, logger, options.maxCheckSteps);

  // Build output schema from OpenAPI response definitions
  // mcp-from-openapi generates outputSchema from response definitions
  // Wrap with status for consistent response format
  // Note: If outputSchema is explicitly undefined (e.g., outputSchemaMode: 'description'),
  // we don't create a wrapped schema - the schema was moved to description
  let wrappedOutputSchema: JsonSchema | undefined;
  if (openapiTool.outputSchema !== undefined) {
    const baseOutputSchema = openapiTool.outputSchema ?? { type: 'string' };
    wrappedOutputSchema = {
      type: 'object',
      properties: {
        status: { type: 'number', description: 'HTTP status code' },
        ok: { type: 'boolean', description: 'Whether the response was successful' },
        data: baseOutputSchema as JsonSchema,
        error: { type: 'string', description: 'Error message for non-ok responses' },
      },
      required: ['status', 'ok'],
    };
  }

  // Build tool metadata with transforms applied
  // Priority: what the generator derives → OpenAPI x-frontmcp → toolTransforms (adapter can override spec)
  const toolMetadata: Record<string, unknown> = {
    id: openapiTool.name,
    name: openapiTool.name,
    ...(openapiTool.title && { title: openapiTool.title }),
    description: openapiTool.description,
    inputSchema: schemaResult.schema.shape || {},
    rawInputSchema: openapiTool.inputSchema,
    // Add output schema for tool/list to expose (only if not moved to description)
    ...(wrappedOutputSchema && { rawOutputSchema: wrappedOutputSchema }),
    ...(openapiTool.annotations && { annotations: { ...openapiTool.annotations } }),
    ...(openapiTool.icons?.length && { icons: openapiTool.icons.map((icon) => ({ ...icon })) }),
    ...(openapiTool._meta && { _meta: { ...openapiTool._meta } }),
  };

  // Track schema conversion failure in metadata for debugging
  if (schemaResult.conversionFailed) {
    toolMetadata['_schemaConversionFailed'] = true;
    toolMetadata['_schemaConversionError'] = schemaResult.error;
  }

  // 1. Apply validated x-frontmcp extensions from OpenAPI spec (base layer)
  if (frontmcpExt) {
    if (frontmcpExt.annotations) {
      toolMetadata['annotations'] = {
        ...((toolMetadata['annotations'] as object) || {}),
        ...frontmcpExt.annotations,
      };
    }
    if (frontmcpExt.tags) {
      toolMetadata['tags'] = [...frontmcpExt.tags];
    }
    if (frontmcpExt.hideFromDiscovery !== undefined) {
      toolMetadata['visibility'] = frontmcpExt.hideFromDiscovery ? 'hidden' : 'public';
    }
    if (frontmcpExt.examples) {
      toolMetadata['examples'] = [...frontmcpExt.examples];
    }
    if (frontmcpExt.cache) {
      toolMetadata['cache'] = { ...frontmcpExt.cache };
    }
    if (frontmcpExt.codecall) {
      toolMetadata['codecall'] = { ...frontmcpExt.codecall };
    }
  }

  // 2. Apply toolTransforms (adapter-level overrides)
  if (toolTransform.annotations) {
    toolMetadata['annotations'] = {
      ...((toolMetadata['annotations'] as object) || {}),
      ...toolTransform.annotations,
    };
  }
  if (toolTransform.tags) {
    const existingTags = (toolMetadata['tags'] as string[]) || [];
    toolMetadata['tags'] = [...existingTags, ...toolTransform.tags];
  }
  if (toolTransform.hideFromDiscovery !== undefined) {
    toolMetadata['visibility'] = toolTransform.hideFromDiscovery ? 'hidden' : 'public';
  }
  if (toolTransform.examples) {
    const existingExamples = (toolMetadata['examples'] as unknown[]) || [];
    toolMetadata['examples'] = [...existingExamples, ...toolTransform.examples];
  }
  if (toolTransform.ui) {
    toolMetadata['ui'] = toolTransform.ui;
  }

  return tool(toolMetadata as unknown as Parameters<typeof tool>[0])(async (input, toolCtx) => {
    // Get the FrontMcpContext for full context access (sessionId, traceId, authInfo, etc.)
    const ctx = toolCtx.context;

    // 0. The names in the model's objects that inputTransforms fills
    const taken = takenNames(openapiTool, input, injectedPlaces);

    // The SDK passes a raw-schema tool's arguments through, so check them against the spec here
    if (argumentCheck) {
      // What the server fills is no argument, except where the schema still asks for it
      const hiddenPlaces = injectedPlaces.filter(({ isListed }) => !isListed);
      const checked = checkValue(argumentCheck, withoutInjected(input, hiddenPlaces, taken), {
        maxSteps: options.maxCheckSteps,
      });
      if (!checked.ok) {
        throw new InvalidInputError(
          `Invalid arguments for tool '${openapiTool.name}': ${textOfProblems(checked.problems, { hasMore: checked.hasMore })}`,
        );
      }
    }

    // 1. Inject transformed values (from inputTransforms). The server's value wins over one the model sent
    const transformContext: InputTransformContext = {
      ctx,
      env: process.env,
      tool: openapiTool,
    };
    const injectedInput = await injectTransformedValues(input, inputTransforms, taken, transformContext);

    // 2. Place the credentials from the context, and from the input for the schemes it carries
    const placed = await placeCredentials(openapiTool, ctx, options, { input: injectedInput, documentCookies });

    // The server's credentials in the request that was built last, which is the one that is sent
    let credentialTexts: string[] = [];
    const requestWith = (credentials: ResolvedSecurity) => {
      // 3. Build request from mapper (now uses injectedInput)
      const request = buildRequestHead(openapiTool, injectedInput, credentials, options.baseUrl, {
        allowPathSlashes: options.allowPathSlashes,
      });
      const { headers } = request;
      const before = new Headers(headers);

      // 4. Apply additional headers
      applyAdditionalHeaders(headers, options.additionalHeaders);

      // 5. Apply custom headers mapper with error handling
      if (options.headersMapper) {
        try {
          const mappedHeaders = options.headersMapper(ctx, headers);
          if (mappedHeaders && typeof mappedHeaders.forEach === 'function') {
            mappedHeaders.forEach((value, key) => {
              headers.set(key, value);
            });
          }
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          throw new Error(`headersMapper failed for tool '${openapiTool.name}': ${errorMessage}`, { cause: err });
        }
      }
      credentialTexts = serverCredentialTexts(openapiTool, {
        credentials,
        before,
        headers,
        input,
        isFromInput: (scheme) => isInputScheme(scheme, options),
      });
      return request;
    };

    // 5b. An operation that requires authentication is sent only with every credential of one of its
    // alternatives, from any source (a key `additionalHeaders` or `headersMapper` sets counts).
    const { rawBody, ...request } = await firstCompleteRequest(openapiTool, placed, requestWith, options);
    const { url, method, headers } = request;

    // 6. Apply custom body mapper with error handling
    let finalBody = rawBody;
    if (options.bodyMapper && rawBody !== undefined) {
      try {
        finalBody = options.bodyMapper(ctx, rawBody);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        throw new Error(`bodyMapper failed for tool '${openapiTool.name}': ${errorMessage}`, { cause: err });
      }
    }

    // 7. Serialize the body in the operation's media type, and check the size of what is sent (10MB default)
    const body = await encodeBody(withBody(openapiTool, request, finalBody));
    const maxRequestSize = options.maxRequestSize ?? DEFAULT_MAX_REQUEST_SIZE;
    const requestSize = typeof body === 'string' ? new TextEncoder().encode(body).byteLength : (body?.byteLength ?? 0);
    if (requestSize > maxRequestSize) {
      throw new Error(`Request body size (${requestSize} bytes) exceeds maximum allowed (${maxRequestSize} bytes)`);
    }

    // 8. Execute request with timeout
    const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), requestTimeout);
    let answerWasRead = false;

    try {
      const fetchUrl = await fetchOfServer(url, options, controller.signal);
      const response = await fetchUrl(url, {
        method,
        headers,
        body,
        signal: controller.signal,
        // SECURITY (GHSA-qh67-4345-cw2q): never auto-follow redirects. `fetch` defaults to
        // `redirect: 'follow'`, which re-sends the request to a destination the UPSTREAM
        // chose, not the operator. Only `baseUrl` is validated, and only for its scheme, so
        // a 3xx is an unvalidated hop — to a cloud metadata address or an RFC1918 host.
        // undici also strips only `Authorization` and `Cookie` across origins and forwards
        // custom headers, which is exactly how this adapter injects API keys, so following
        // hands the backend credential to the redirect target. `manual` makes the 3xx
        // visible here so it can be refused instead of chased.
        redirect: 'manual',
      });

      // A redirect is not followed. REST operations resolve in one hop; surface the 3xx (or a
      // browser runtime's status-0 `opaqueredirect`) as a failure rather than chasing it.
      if (isRedirectResponse(response)) {
        logger.warn(`[${openapiTool.name}] upstream returned a redirect; not followed`, {
          status: response.status,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: response.status,
                error: `Upstream returned a redirect (${response.status}); not followed to protect injected credentials.`,
              }),
            },
          ],
          isError: true,
          _meta: answerDataOf(new OpenApiRedirectNotFollowedError(openapiTool.name, response.status), false),
        };
      }

      // 9. Parse response (returns structured OpenApiResponse)
      const apiResponse = await parseResponse(response, { maxResponseSize: options.maxResponseSize });
      answerWasRead = true;
      clearTimeout(timeoutId);

      // 10. Apply post-tool output transform if configured
      let transformedData = apiResponse.data;
      if (postToolTransform) {
        const transformCtx: PostToolTransformContext = {
          ctx,
          tool: openapiTool,
          status: apiResponse.status,
          ok: apiResponse.ok,
          adapterOptions: options,
        };

        // Check filter (if provided)
        const shouldTransform = postToolTransform.filter ? postToolTransform.filter(transformCtx) : true;

        if (shouldTransform) {
          try {
            transformedData = await postToolTransform.transform(apiResponse.data, transformCtx);
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            const errorStack = err instanceof Error ? err.stack : undefined;
            logger.error(`[${openapiTool.name}] Post-tool output transform failed`, {
              error: errorMessage,
              stack: errorStack,
              status: apiResponse.status,
              ok: apiResponse.ok,
            });
            // Keep original data on transform failure
          }
        }
      }

      // 10b. The server's credentials stay with the server when the API repeats them, in an error or in its data
      transformedData = await redactSentCredentials(transformedData, credentialTexts);

      // 11. Convert non-ok responses to MCP error format: the status, error and body as text, and
      // `_meta: { code: 'OPENAPI_UPSTREAM_ERROR', status, errorId, timestamp }`
      if (!apiResponse.ok) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: apiResponse.status,
                error: await redactSentCredentials(apiResponse.error, credentialTexts),
                data: transformedData,
              }),
            },
          ],
          isError: true,
          _meta: answerDataOf(new OpenApiUpstreamError(openapiTool.name, apiResponse.status), false),
        };
      }

      // 12. Return successful response with status
      return {
        status: apiResponse.status,
        ok: true,
        data: transformedData,
      };
    } catch (err) {
      // The signal says it: a body that is still arriving can end with an error of the connection
      const wasAborted = controller.signal.aborted || (err as { name?: unknown } | null)?.name === 'AbortError';
      if (wasAborted && !answerWasRead) {
        const timeoutError = new Error(`Request timeout after ${requestTimeout}ms for tool '${openapiTool.name}'`);
        logger.error(`[${openapiTool.name}] API request timeout`, {
          timeout: requestTimeout,
          url: urlForLogs(url),
          method,
        });
        throw timeoutError;
      }
      // Log all other API request errors
      const failure = requestErrorOf(err, url);
      logger.error(`[${openapiTool.name}] API request failed`, {
        url: urlForLogs(url),
        method,
        error:
          failure instanceof Error ? { name: failure.name, message: failure.message, stack: failure.stack } : failure,
      });
      throw failure;
    } finally {
      clearTimeout(timeoutId);
      controller.abort();
    }
  });
}

/** Default timeout for transform injection: 5 seconds */
const DEFAULT_TRANSFORM_TIMEOUT_MS = 5000;

/** Default request timeout: 30 seconds */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/** Default max request body size: 10MB */
const DEFAULT_MAX_REQUEST_SIZE = 10 * 1024 * 1024;

/** Reserved keys that cannot be used as inputKey (prototype pollution protection) */
const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];

/**
 * Safely inject a single transform value with timeout and error handling
 *
 * @param transform - Transform to apply
 * @param ctx - Transform context
 * @param timeoutMs - Timeout in milliseconds
 * @returns Injected value or undefined
 */
async function safeInject(
  transform: InputTransform,
  ctx: InputTransformContext,
  timeoutMs: number = DEFAULT_TRANSFORM_TIMEOUT_MS,
): Promise<unknown> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    const result = await Promise.race([
      Promise.resolve(transform.inject(ctx)),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`Transform timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return result;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    throw new Error(`Input transform for '${transform.inputKey}' failed: ${errorMessage}`, { cause: err });
  } finally {
    // Always clear the timeout to prevent memory leaks
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Validate that input is a plain object (not null, array, or primitive)
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The input object with the transformed values in place of the ones the caller sent
 */
async function injectTransformedValues(
  input: unknown,
  transforms: InputTransform[],
  taken: TakenNames,
  ctx: InputTransformContext,
): Promise<Record<string, unknown>> {
  // Validate input is a plain object to prevent prototype pollution
  if (!isPlainObject(input)) {
    throw new InvalidInputError(`Invalid input type: expected object, got ${input === null ? 'null' : typeof input}`);
  }

  if (transforms.length === 0) return input;

  const places = transforms.flatMap(placesOfTransform);
  assertNoneRefused(ctx.tool, input, taken);
  const values: InjectedValue[] = [];
  for (const transform of transforms) {
    // Prototype pollution protection: reject reserved keys
    if (RESERVED_KEYS.includes(transform.inputKey)) {
      throw new Error(
        `Invalid inputKey '${transform.inputKey}': reserved keys (${RESERVED_KEYS.join(', ')}) cannot be used`,
      );
    }

    values.push({ places: placesOfTransform(transform), value: await safeInject(transform, ctx) });
  }

  const result = withoutInjected(withObjectDefaults(ctx.tool, input, places), places, taken);
  setInjected(ctx.tool, result, taken, values);
  return result;
}

const SUBSCHEMA_KEYWORDS = [
  'items',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
];
const SUBSCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'prefixItems'];
const SUBSCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];

/**
 * The input schema for the check of a call's arguments: a credential argument (`securitySchemesInInput`) may be left to
 * the server, which `firstCompleteRequest` checks on the built request.
 */
function withoutRequiredCredentials({ inputSchema, mapper }: McpOpenAPITool): unknown {
  if (!Array.isArray(inputSchema?.required)) return inputSchema;
  const credentialKeys = new Set(mapper.filter(({ security }) => security).map(({ inputKey }) => inputKey));
  return { ...inputSchema, required: inputSchema.required.filter((key) => !credentialKeys.has(key)) };
}

/**
 * A schema relaxed where a strict check would refuse calls the API takes: `format` is an annotation in draft 2020-12, and
 * an open `oneOf` matches more than one branch for most objects.
 */
function relaxSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(relaxSchema);
  if (typeof schema !== 'object' || schema === null) return schema;

  const relaxed: Record<string, unknown> = { ...(schema as Record<string, unknown>) };
  delete relaxed['format'];
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (keyword in relaxed) relaxed[keyword] = relaxSchema(relaxed[keyword]);
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const subschemas = relaxed[keyword];
    if (Array.isArray(subschemas)) relaxed[keyword] = subschemas.map(relaxSchema);
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const subschemasByName = relaxed[keyword];
    if (typeof subschemasByName === 'object' && subschemasByName !== null) {
      relaxed[keyword] = Object.fromEntries(
        Object.entries(subschemasByName).map(([name, subschema]) => [name, relaxSchema(subschema)]),
      );
    }
  }

  const exclusiveBranches = relaxed['oneOf'];
  if (Array.isArray(exclusiveBranches)) {
    delete relaxed['oneOf'];
    const branches = exclusiveBranches.map(relaxSchema);
    if (Array.isArray(relaxed['anyOf'])) {
      const allOf = Array.isArray(relaxed['allOf']) ? relaxed['allOf'] : [];
      relaxed['allOf'] = [...allOf, { anyOf: branches }];
    } else {
      relaxed['anyOf'] = branches;
    }
  }
  return relaxed;
}

/**
 * The check of a call's arguments, and warnings that name the keywords it leaves out and the patterns that can take too
 * long to match.
 */
function getArgumentCheck(
  openapiTool: McpOpenAPITool,
  { ofArguments }: ToolInputChecks,
  logger: FrontMcpLogger,
  maxCheckSteps = MAX_CHECK_STEPS,
): z.ZodTypeAny {
  const { schema, unchecked, tooLargeUnions, tooWideObjects, slowPatterns } = ofArguments();
  if (unchecked.length > 0) {
    logger.warn(
      `[${openapiTool.name}] Arguments are not checked against ${placesIn(unchecked)} of the input schema, only by the API`,
    );
  }
  if (tooLargeUnions.length > 0) {
    logger.warn(
      `[${openapiTool.name}] The union at ${placesIn(tooLargeUnions)} of the input schema is too large: to ` +
        `check any value of it can take more than ${maxCheckSteps} steps, so a call with one is refused. Raise ` +
        'maxCheckSteps, or write the constants among its branches as one enum',
    );
  }
  if (tooWideObjects.length > 0) {
    logger.warn(
      `[${openapiTool.name}] The object at ${placesIn(tooWideObjects)} of the input schema declares more properties than ` +
        `a check can read (${MOST_PROPERTIES}), so a call with one is refused. Put some of them into objects of their own, ` +
        'or describe equal ones with additionalProperties or patternProperties',
    );
  }
  for (const { pattern, path } of slowPatterns()) {
    logger.warn(
      escapeControlCharacters(
        `[${openapiTool.name}] The pattern ${pattern} at ${path || '/'} of the input schema can take too long for a ` +
          'text of 1,000 characters. The call is refused then, and not sent to the API',
      ),
    );
  }
  return schema;
}

/** The first ten places of a schema, as a warning names them. */
function placesIn(places: string[]): string {
  const more = places.length > 10 ? `, and ${places.length - 10} more` : '';
  return escapeControlCharacters(places.slice(0, 10).map(shortened).join(', ')) + more;
}

/**
 * Result of schema conversion with success indicator
 */
interface SchemaConversionResult {
  schema: z.ZodObject;
  conversionFailed: boolean;
  error?: string;
}

/**
 * Converts a JSON Schema to a Zod schema for runtime validation
 *
 * @param openapiTool - The tool, whose name an error reports
 * @param inputChecks - The checks of its input schema
 * @param logger - Logger instance
 * @returns Schema conversion result with success indicator
 */
function getZodSchemaFromJsonSchema(
  { inputSchema: jsonSchema, name: toolName }: McpOpenAPITool,
  { listed }: ToolInputChecks,
  logger: FrontMcpLogger,
): SchemaConversionResult {
  if (typeof jsonSchema !== 'object' || jsonSchema === null) {
    logger.warn(`[${toolName}] No valid JSON schema provided, using permissive schema`);
    return { schema: z.looseObject({}), conversionFailed: true, error: 'No valid JSON schema' };
  }

  try {
    return { schema: listed().schema as z.ZodObject, conversionFailed: false };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[${toolName}] Failed to generate Zod schema, using permissive schema. ` +
        `Tool will accept any input but may fail at API level. Error: ${errorMessage}`,
    );
    return { schema: z.looseObject({}), conversionFailed: true, error: errorMessage };
  }
}
