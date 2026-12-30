import { type McpOpenAPITool } from 'mcp-from-openapi';

import { safeParseInput, z, type JSONSchema } from '@frontmcp/lazy-zod';
import { InvalidInputError, tool, type FrontMcpLogger } from '@frontmcp/sdk';
import {
  escapeControlCharacters,
  isPatternSafe,
  isRedirectResponse,
  matchLimitCheck,
  partsWithLimit,
  type MatchLimitCheck,
} from '@frontmcp/utils';

import { validateFrontMcpExtension, type ValidatedFrontMcpExtension } from './openapi.frontmcp-schema';
import {
  setInjected,
  takenNames,
  textOfPlace,
  withObjectDefaults,
  withoutInjected,
  type InjectedValue,
  type TakenNames,
} from './openapi.injected-inputs';
import { placesOfTransform, type OnLeftOut } from './openapi.injected-places';
import { withSubschemas, zodSchemaOf } from './openapi.json-schema';
import { isJsonObject, shortened } from './openapi.names';
import { serializeBody } from './openapi.request-body';
import { assertRequestHasCredential, resolveToolSecurity } from './openapi.security';
import type {
  ExtendedToolMetadata,
  InputTransform,
  InputTransformContext,
  OpenApiAdapterOptions,
  PostToolTransformContext,
} from './openapi.types';
import { openOneOf, referredBy, withoutUnresolvedRefs } from './openapi.unresolved-refs';
import { applyAdditionalHeaders, namesServer, noServerText, parseResponse, requestOf } from './openapi.utils';

/** The inputs a warning names, each once in a process: also when the tools are built again. */
const warnedInputs = new Set<string>();

/** Writes a warning for what is left out of a place of a request. */
function warnOfLeftOut(tool: McpOpenAPITool, adapter: string, logger: FrontMcpLogger): OnLeftOut {
  return (place, text) => {
    // A call can choose the name of a property, so the property is no part of the key
    const key = JSON.stringify([adapter, tool.name, place.inputKey]);
    if (warnedInputs.has(key)) return;
    warnedInputs.add(key);
    const sentIn = place.sentIn ?? tool.mapper.find(({ inputKey }) => inputKey === place.inputKey)?.type;
    logger.warn(
      escapeControlCharacters(
        `[OpenAPI Adapter: ${adapter}] '${shortened(textOfPlace(place))}' (${sentIn}) of '${shortened(tool.name)}': ${text}`,
      ),
    );
  };
}

/** Names the places of the input schema that the check of the arguments leaves out. */
function warnOfUnchecked(toolName: string, places: string[], logger: FrontMcpLogger): void {
  const more = places.length > 10 ? `, and ${places.length - 10} more` : '';
  const shown = places.slice(0, 10).map(shortened).join(', ') + more;
  logger.warn(
    escapeControlCharacters(
      `[${toolName}] Arguments are not checked against ${shown} of the input schema, only by the API`,
    ),
  );
}

/** JSON Schema type from Zod v4 */
type JsonSchema = JSONSchema.JSONSchema;

/**
 * Create a FrontMCP tool from an OpenAPI tool definition
 *
 * @param openapiTool - OpenAPI tool with mapper
 * @param options - Adapter options
 * @param logger - Logger instance
 * @returns FrontMCP tool
 */
export function createOpenApiTool(
  openapiTool: McpOpenAPITool,
  options: OpenApiAdapterOptions,
  logger: FrontMcpLogger,
  documentCookies?: ReadonlySet<string>,
) {
  // Cast metadata to extended type (includes adapter-added fields)
  const metadata = openapiTool.metadata as ExtendedToolMetadata;

  // Get transforms stored in metadata by adapter
  const inputTransforms = metadata.adapter?.inputTransforms ?? [];
  const toolTransform = metadata.adapter?.toolTransform ?? {};
  const postToolTransform = metadata.adapter?.postToolTransform;
  const injectedPlaces = inputTransforms.flatMap(placesOfTransform);
  const onLeftOut = warnOfLeftOut(openapiTool, options.name, logger);

  // Validate and parse x-frontmcp extension from OpenAPI spec
  const frontmcpValidation = validateFrontMcpExtension(metadata.frontmcp, openapiTool.name, logger);
  const frontmcpExt: ValidatedFrontMcpExtension | null = frontmcpValidation.data;

  // Convert JSON Schema to Zod schema for input validation
  // With the references of the document kept, its `#` is not the input schema of the tool, unless an option gives that
  const isWhole = options.loadOptions?.dereference !== false || metadata.adapter?.isInputSchemaGiven === true;
  const { schema: checkedSchema, unchecked } = withoutUnresolvedRefs(openapiTool.inputSchema, isWhole);
  if (unchecked.length > 0) warnOfUnchecked(openapiTool.name, unchecked, logger);
  const schemaResult = getZodSchemaFromJsonSchema(checkedSchema as JsonSchema, openapiTool.name, logger);
  const compile = (jsonSchema: unknown) =>
    getZodSchemaFromJsonSchema(jsonSchema as JsonSchema, openapiTool.name, logger);
  const argumentJsonSchema = schemaResult.conversionFailed
    ? undefined
    : toArgumentJsonSchema(checkedSchema, openapiTool.mapper);
  const argumentCheck = argumentJsonSchema && compile(argumentJsonSchema);
  const argumentSchemaFor =
    argumentCheck &&
    !argumentCheck.conversionFailed &&
    schemaPicker(argumentJsonSchema, argumentCheck.schema, {
      compile: (rest) => compile(rest).schema,
      undecided: z.never(STEP_LIMIT_REACHED),
    });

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
    // Where a `$ref` is left out, what is shown of the tool is the schema of the document, with it
    inputSchema: (unchecked.length === 0 && schemaResult.schema.shape) || {},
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
      toolMetadata['hideFromDiscovery'] = frontmcpExt.hideFromDiscovery;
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
    toolMetadata['hideFromDiscovery'] = toolTransform.hideFromDiscovery;
  }
  if (toolTransform.examples) {
    const existingExamples = (toolMetadata['examples'] as unknown[]) || [];
    toolMetadata['examples'] = [...existingExamples, ...toolTransform.examples];
  }
  if (toolTransform.ui) {
    toolMetadata['ui'] = toolTransform.ui;
  }

  let isCookieEncodingNamed = false;

  return tool(toolMetadata as unknown as Parameters<typeof tool>[0])(async (input, toolCtx) => {
    // Get the FrontMcpContext for full context access (sessionId, traceId, authInfo, etc.)
    const ctx = toolCtx.context;

    // 0. The names in the model's objects that inputTransforms fills
    const taken = takenNames(openapiTool, input, injectedPlaces);

    // The SDK passes a raw-schema tool's arguments through, so check them against the spec here
    if (argumentSchemaFor) {
      // What the server fills is no argument, except where the schema still asks for it
      const hiddenPlaces = injectedPlaces.filter(({ isListed }) => !isListed);
      const checkedInput = withoutInjected(input, hiddenPlaces, taken);
      const validation = safeParseInput(argumentSchemaFor(checkedInput), checkedInput);
      if (!validation.success) {
        const problems = validation.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`);
        throw new InvalidInputError(`Invalid arguments for tool '${openapiTool.name}': ${problems.join('; ')}`);
      }
    }

    // 1. Inject transformed values (from inputTransforms). The server's value wins over one the model sent
    const transformContext: InputTransformContext = {
      ctx,
      env: process.env,
      tool: openapiTool,
    };
    const injectedInput = await injectTransformedValues(input, inputTransforms, taken, transformContext, onLeftOut);

    // 2. Resolve security from context, and from the input for the schemes it carries. Whether the
    // operation is authenticated is decided on the request as built (step 5b), after
    // `additionalHeaders` and `headersMapper`, which may supply the credential.
    const given = new Set<string>();
    const security = await resolveToolSecurity(openapiTool, ctx, options, {
      input: injectedInput,
      deferCredentialCheck: true,
      documentCookies,
      given,
    });

    // 3. Build request from mapper (now uses injectedInput)
    if (!options.baseUrl && !namesServer(openapiTool)) {
      const operation = `${metadata.method.toUpperCase()} ${metadata.path}`;
      throw new Error(`[OpenAPI Adapter: ${options.name}] ${noServerText(operation)}`);
    }
    const { allowPathSlashes, rawCookieCredentials } = options;
    const requestOptions = { allowPathSlashes, rawCookieCredentials };
    const request = requestOf(openapiTool, injectedInput, security, options.baseUrl, requestOptions, onLeftOut);
    if (rawCookieCredentials === undefined && !isCookieEncodingNamed) {
      const encoded = Object.entries(security.cookies ?? {}).find(([, value]) => encodeURIComponent(value) !== value);
      isCookieEncodingNamed = encoded !== undefined;
      if (encoded) warnOfEncodedCookie(openapiTool.name, encoded[0], logger);
    }
    const { url, headers, body: requestBody, wholeBody } = request;

    // 4. Apply additional headers
    applyAdditionalHeaders(headers, options.additionalHeaders);

    const headersBefore = new Headers(headers);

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

    // 5b. An operation that requires authentication is sent only with a credential for one of its
    // own security schemes, from any source (a bearer token does not make an API-key operation
    // authenticated, a key `additionalHeaders` or `headersMapper` sets does).
    assertRequestHasCredential(openapiTool, url, headers, { options, given, headersBefore });

    // 6. Apply custom body mapper with error handling
    let finalBody = requestBody;
    if (options.bodyMapper && requestBody) {
      try {
        finalBody = options.bodyMapper(ctx, requestBody);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        throw new Error(`bodyMapper failed for tool '${openapiTool.name}': ${errorMessage}`, { cause: err });
      }
    }

    // 7. Serialize body, set its content-type and check size limit
    let serializedBody: string | undefined;
    if (finalBody) {
      try {
        serializedBody = serializeBody(finalBody, headers, wholeBody);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Failed to serialize request body for tool '${openapiTool.name}': ${errorMessage}. ` +
            `Body may contain circular references, BigInt, or non-serializable values.`,
          { cause: err },
        );
      }
      // Check request body size limit (10MB default)
      const maxRequestSize = options.maxRequestSize ?? DEFAULT_MAX_REQUEST_SIZE;
      if (serializedBody.length > maxRequestSize) {
        throw new Error(
          `Request body size (${serializedBody.length} bytes) exceeds maximum allowed (${maxRequestSize} bytes)`,
        );
      }
    }

    // 8. Execute request with timeout
    const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), requestTimeout);

    try {
      const response = await fetch(url, {
        method: openapiTool.metadata.method.toUpperCase(),
        headers,
        body: serializedBody,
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
          _meta: {
            status: response.status,
            code: 'OPENAPI_REDIRECT_NOT_FOLLOWED',
            errorCode: 'OPENAPI_REDIRECT_NOT_FOLLOWED',
          },
        };
      }

      // 9. Parse response (returns structured OpenApiResponse)
      const apiResponse = await parseResponse(response, { maxResponseSize: options.maxResponseSize });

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

      // 11. Convert non-ok responses to MCP error format
      if (!apiResponse.ok) {
        // Return MCP error format with status in _meta
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: apiResponse.status,
                error: apiResponse.error,
                data: transformedData,
              }),
            },
          ],
          isError: true,
          _meta: {
            status: apiResponse.status,
            code: 'OPENAPI_UPSTREAM_ERROR',
            errorCode: 'OPENAPI_ERROR',
          },
        };
      }

      // 12. Return successful response with status
      return {
        status: apiResponse.status,
        ok: true,
        data: transformedData,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        const timeoutError = new Error(`Request timeout after ${requestTimeout}ms for tool '${openapiTool.name}'`);
        logger.error(`[${openapiTool.name}] API request timeout`, {
          timeout: requestTimeout,
          url: urlWithoutQuery(url),
          method: openapiTool.metadata.method.toUpperCase(),
        });
        throw timeoutError;
      }
      // Log all other API request errors
      logger.error(`[${openapiTool.name}] API request failed`, {
        url: urlWithoutQuery(url),
        method: openapiTool.metadata.method.toUpperCase(),
        error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
      });
      throw err;
    } finally {
      clearTimeout(timeoutId);
      controller.abort();
    }
  });
}

/** The request URL without its query string and fragment, which can carry a credential, for logs. */
function urlWithoutQuery(url: string): string {
  const queryStart = url.indexOf('?');
  const fragmentStart = url.indexOf('#');
  const cutPoints = [queryStart, fragmentStart].filter((index) => index !== -1);
  return cutPoints.length === 0 ? url : url.slice(0, Math.min(...cutPoints));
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

function warnOfEncodedCookie(toolName: string, cookieName: string, logger: FrontMcpLogger): void {
  logger.warn(
    `[${toolName}] The credential of the cookie '${escapeControlCharacters(cookieName)}' is sent percent-encoded. If the ` +
      'API compares it as it arrives, set `rawCookieCredentials: true` to send it as it is given; `false` keeps this ' +
      'without the warning.',
  );
}

/**
 * The input object with the transformed values in place of the ones the caller sent
 */
async function injectTransformedValues(
  input: unknown,
  transforms: InputTransform[],
  taken: TakenNames,
  ctx: InputTransformContext,
  onLeftOut: OnLeftOut,
): Promise<Record<string, unknown>> {
  // Validate input is a plain object to prevent prototype pollution
  if (!isPlainObject(input)) {
    throw new InvalidInputError(`Invalid input type: expected object, got ${input === null ? 'null' : typeof input}`);
  }

  if (transforms.length === 0) return input;

  const places = transforms.flatMap(placesOfTransform);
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
  setInjected(ctx.tool, result, taken, values, onLeftOut);
  return result;
}

/**
 * The schema a call's arguments are checked against. It is the input schema, relaxed where a
 * strict check would refuse calls the API takes: `format` is an annotation in draft 2020-12, an
 * open `oneOf` matches more than one branch for most objects, a credential argument
 * (`securitySchemesInInput`) may be left to the server, which `assertRequestHasCredential` checks
 * on the built request, and a `pattern` whose matching time can grow out of proportion to the
 * value is left to the API.
 */
function toArgumentJsonSchema(inputSchema: unknown, mapper: McpOpenAPITool['mapper']): JsonSchema {
  const argumentSchema = relaxSchema(inputSchema) as Record<string, unknown>;
  const credentialKeys = new Set(mapper.filter(({ security }) => security).map(({ inputKey }) => inputKey));
  const required = argumentSchema['required'];
  if (Array.isArray(required)) {
    argumentSchema['required'] = required.filter((key) => !credentialKeys.has(key));
  }
  return argumentSchema as JsonSchema;
}

/** What is said of a value where the step limit leaves open whether it keeps to its schema. */
export const STEP_LIMIT_REACHED = 'a text reaches the step limit of the patterns';

/** How {@link schemaPicker} makes the schema for a value with a text that reaches the step limit. */
interface PickedSchemas {
  compile: (jsonSchema: unknown) => z.ZodTypeAny;
  /**
   * For a value where the text is the name of a property, or stands in a `oneOf`: its patterns decide more there. Where
   * the texts of such a schema can't be counted, every value is refused. Without it, such a value is checked with a schema
   * that takes more, in which no pattern decides.
   */
  undecided?: z.ZodTypeAny;
}

/**
 * Picks the Zod schema to check a value with: `schema`, which is compiled from `jsonSchema`, or, where a text of the
 * value reaches the limit of `matchLimitCheck`, the same one without the patterns that have the limit.
 */
export function schemaPicker(
  jsonSchema: unknown,
  schema: z.ZodTypeAny,
  { compile, undecided }: PickedSchemas,
): (value: unknown) => z.ZodTypeAny {
  let limit: { unmatchedIn?: MatchLimitCheck } | undefined;
  let rest: { schema: z.ZodTypeAny; unmatchedIn?: MatchLimitCheck } | undefined;
  let open: typeof rest;
  const compileRest = (restSchema: unknown) => ({
    schema: compile(restSchema),
    unmatchedIn: matchLimitCheck(restSchema, 'zod'),
  });
  return (value) => {
    limit ??= { unmatchedIn: matchLimitCheck(jsonSchema, 'zod') };
    if (!limit.unmatchedIn?.(value)) return schema;
    rest ??= compileRest(withoutLimitedPatterns(jsonSchema));
    const unmatched = rest.unmatchedIn?.(value);
    if (!unmatched) return rest.schema;
    if (undecided) return rest.unmatchedIn?.uncounted ? z.never(unmatched.message) : undecided;
    open ??= compileRest(withoutLimitedPatterns(jsonSchema, true));
    return open.unmatchedIn?.(value) ? z.unknown() : open.schema;
  };
}

/** Where a value can keep to its schema because of a text that does not match. */
const DECIDING_KEYWORDS = ['oneOf', 'contains', 'not', 'if'];

/**
 * A copy of a schema without the patterns that have a limit. Those in `patternProperties` stay, and so do those below a
 * keyword of {@link DECIDING_KEYWORDS} and in the definitions it refers to. With `isOpen`, none stays, and a schema that
 * had one takes more: a value may match several branches of its `oneOf`, and any number of items its `contains`.
 */
function withoutLimitedPatterns(root: unknown, isOpen = false): unknown {
  const kept = isOpen ? new Set() : definitionsThatDecide(root);
  const limited = partsWithLimit(root, 'zod');
  const read = (schema: unknown): unknown => {
    if (Array.isArray(schema)) return schema.map(read);
    if (!isJsonObject(schema) || kept.has(schema)) return schema;

    const rest = withSubschemas(schema, read);
    if (!isOpen) {
      for (const keyword of DECIDING_KEYWORDS) if (keyword in schema) rest[keyword] = schema[keyword];
    } else {
      if (limited.has(schema['contains'])) delete rest['maxContains'];
      leaveOutLimitedNames(rest);
      if (Array.isArray(schema['oneOf']) && limited.has(schema['oneOf'])) {
        rest['oneOf'] = schema['oneOf'].map(read);
        openOneOf(rest);
      }
    }
    if (typeof rest['pattern'] === 'string' && hasLimit(rest['pattern'])) delete rest['pattern'];
    return rest;
  };
  return read(root);
}

const hasLimit = (pattern: string): boolean => matchLimitCheck({ pattern }) !== undefined;

/** Leaves out the patterns for names that have a limit. A name that one of them takes is no additional one then. */
function leaveOutLimitedNames(schema: Record<string, unknown>): void {
  const names = isJsonObject(schema['patternProperties']) ? Object.entries(schema['patternProperties']) : [];
  const others = names.filter(([pattern]) => !hasLimit(pattern));
  if (others.length === names.length) return;
  schema['patternProperties'] = Object.fromEntries(others);
  delete schema['additionalProperties'];
}

/** The definitions of a schema that a keyword of {@link DECIDING_KEYWORDS} refers to, also through others. */
function definitionsThatDecide(root: unknown): Set<unknown> {
  const definitions = new Set<unknown>();
  const followed = new Set<unknown>();
  const follow = (part: unknown): void => {
    if (typeof part !== 'object' || part === null || followed.has(part)) return;
    followed.add(part);
    Object.values(part).forEach(follow);
    const definition = isJsonObject(part) ? referredBy(root, part['$ref']) : undefined;
    if (definition === undefined) return;
    definitions.add(definition);
    follow(definition);
  };
  const find = (schema: unknown): unknown => {
    if (Array.isArray(schema)) schema.forEach(find);
    if (!isJsonObject(schema)) return schema;
    for (const keyword of DECIDING_KEYWORDS) follow(schema[keyword]);
    return withSubschemas(schema, find);
  };
  find(root);
  return definitions;
}

function relaxSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(relaxSchema);
  if (typeof schema !== 'object' || schema === null) return schema;

  const relaxed = withSubschemas(schema as Record<string, unknown>, relaxSchema);
  delete relaxed['format'];
  if (typeof relaxed['pattern'] === 'string' && !isPatternSafe(relaxed['pattern'])) delete relaxed['pattern'];
  const propertyPatterns = relaxed['patternProperties'];
  if (typeof propertyPatterns === 'object' && propertyPatterns !== null) {
    if (Object.keys(propertyPatterns).some((propertyPattern) => !isPatternSafe(propertyPattern))) {
      delete relaxed['patternProperties'];
      delete relaxed['additionalProperties'];
    }
  }
  if (Array.isArray(relaxed['oneOf'])) {
    relaxed['oneOf'] = relaxed['oneOf'].map(relaxSchema);
    openOneOf(relaxed);
  }
  return relaxed;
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
 * @param jsonSchema - JSON Schema
 * @param toolName - Tool name for error reporting
 * @param logger - Logger instance
 * @returns Schema conversion result with success indicator
 */
function getZodSchemaFromJsonSchema(
  jsonSchema: JsonSchema,
  toolName: string,
  logger: FrontMcpLogger,
): SchemaConversionResult {
  if (typeof jsonSchema !== 'object' || jsonSchema === null) {
    logger.warn(`[${toolName}] No valid JSON schema provided, using permissive schema`);
    return { schema: z.looseObject({}), conversionFailed: true, error: 'No valid JSON schema' };
  }

  try {
    // Zod 4 native JSON Schema → Zod conversion (semi-experimental in Zod
    // 4.3.x but stable for the JSON Schema subset OpenAPI specs produce).
    const zodSchema = zodSchemaOf(jsonSchema);
    if (typeof zodSchema?.parse !== 'function') {
      throw new Error('Conversion did not produce a valid Zod schema.');
    }
    return { schema: zodSchema as unknown as z.ZodObject, conversionFailed: false };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[${toolName}] Failed to generate Zod schema, using permissive schema. ` +
        `Tool will accept any input but may fail at API level. Error: ${errorMessage}`,
    );
    return { schema: z.looseObject({}), conversionFailed: true, error: errorMessage };
  }
}
