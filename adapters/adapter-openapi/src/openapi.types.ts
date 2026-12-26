import type {
  GenerateOptions,
  HTTPMethod,
  LoadOptions,
  McpOpenAPITool,
  ParameterLocation,
  SecurityContext,
  ToolMetadata,
} from 'mcp-from-openapi';
import { type OAS30, type OAS31, type OAS32 } from 'openapi-spec';

import type { FrontMcpContext, FrontMcpLogger, ToolAnnotations, ToolExample, ToolUIConfig } from '@frontmcp/sdk';

import type { SpecPollerOptions } from './openapi-spec-poller.types';

/** An HTTP method in any of its usual cases; `includeMethods` and `excludeMethods` ignore the case. */
export type OpenApiHttpMethod = HTTPMethod | Uppercase<HTTPMethod> | Capitalize<HTTPMethod>;

/** `GenerateOptions` from mcp-from-openapi, with method filters that take any case. */
export type OpenApiGenerateOptions = Omit<GenerateOptions, 'includeMethods' | 'excludeMethods'> & {
  includeMethods?: OpenApiHttpMethod[];
  excludeMethods?: OpenApiHttpMethod[];
};

// ============================================================================
// Input Transform Types
// ============================================================================

/**
 * Context available when injecting values at request time
 */
export interface InputTransformContext {
  /** FrontMCP request context with authInfo, sessionId, traceId, etc. */
  ctx: FrontMcpContext;
  /** Environment variables */
  env: NodeJS.ProcessEnv;
  /** The OpenAPI tool being executed */
  tool: McpOpenAPITool;
}

/**
 * Single input transform configuration.
 * Removes a name from the tool's schema and injects its value at request time.
 */
export interface InputTransform {
  /**
   * The name of a parameter or top-level body field, or an input of the tool (`queryId` for an `id` of the query when the
   * body has one too). The value fills every parameter and top-level body field of the name, and the schema visible to
   * AI/users has none of them.
   */
  inputKey: string;

  /**
   * Value injector function called at request time.
   * Returns the value to inject for this input.
   */
  inject: (ctx: InputTransformContext) => unknown | Promise<unknown>;
}

/** An input of a tool that an injected value is for, or a property of an input that is an object. */
export interface InjectedPlace {
  /** The input. */
  inputKey: string;
  /** The property of the input's object; without it, the input itself. */
  property?: string;
  /** The field of a form that is one input, when the property is one of the object in that field. */
  field?: string;
  /** The place of the request the object's properties are sent in. */
  sentIn?: ParameterLocation;
  /**
   * When the value is set. A value the caller sends is dropped or refused in any case; `ifSent` sets the server's in its
   * stead.
   */
  fill: 'always' | 'ifSent' | 'never';
  /** The field, parameter or credential sent beside the object whose name is refused in it, rather than dropped. */
  refusedFor?: string;
  /** Whether the document names it. */
  isNamed: boolean;
  /** Whether the tool still lists the property, because a part of the object's schema (`oneOf`, `allOf`) has it. */
  isListed?: boolean;
  /** Its name in the request, where each property is sent as a pair of its own. */
  pair?: PairName;
  /** Whether the object is made for the value when the caller sends none. */
  isMade?: boolean;
  /** Whether the form that the object is a field of is made too. */
  isFormMade?: boolean;
  /** The document's default for the object: sent for a required one the caller leaves out, and in one that is made. */
  default?: Record<string, unknown>;
}

/** The name of a pair, which some APIs read other names as. */
export interface PairName {
  name: string;
  /** What stands before each property in its name: the `filter` of `filter[size]`, in a `deepObject`. */
  prefix?: string;
  /** Whether some API reads the name of another property of the object as this one. */
  isReadAs: (property: string) => boolean;
}

/** A transform of one tool, with the places its value goes to when these are more than the input it names. */
export interface ToolInputTransform extends InputTransform {
  /** Each input and top-level property of its name: `queryId` and `bodyId` for `id`, or `id` in the input `body`. */
  places?: InjectedPlace[];
  /** Whether `inputKey` is the input of a security scheme, here or in another tool: its value goes to no other place. */
  isCredential?: boolean;
}

/**
 * Input transform configuration options.
 * Supports global, per-tool, and dynamic transforms.
 */
export interface InputTransformOptions {
  /**
   * Global transforms applied to ALL tools.
   * Use for common patterns like tenant headers.
   */
  global?: InputTransform[];

  /**
   * Per-tool transforms keyed by tool name.
   * These are combined with global transforms.
   */
  perTool?: Record<string, InputTransform[]>;

  /**
   * Dynamic transform generator function.
   * Called for each tool to generate transforms programmatically.
   * Useful when transforms depend on tool metadata.
   */
  generator?: (tool: McpOpenAPITool) => InputTransform[];
}

// ============================================================================
// OpenAPI Extension Types (x-frontmcp)
// ============================================================================

/**
 * The OpenAPI extension key for FrontMCP metadata.
 * Add this to operations in your OpenAPI spec to configure tool behavior.
 *
 * @example OpenAPI YAML
 * ```yaml
 * paths:
 *   /users:
 *     get:
 *       operationId: listUsers
 *       summary: List all users
 *       x-frontmcp:
 *         annotations:
 *           readOnlyHint: true
 *           idempotentHint: true
 *         cache:
 *           ttl: 300
 *         tags:
 *           - users
 * ```
 */
export const FRONTMCP_EXTENSION_KEY = 'x-frontmcp';

/**
 * Cache configuration for tools.
 */
export interface FrontMcpCacheConfig {
  /**
   * Time-to-live in seconds for cached responses.
   */
  ttl?: number;

  /**
   * If true, cache window slides on each access.
   * If false, cache expires at fixed time from first access.
   */
  slideWindow?: boolean;
}

/**
 * CodeCall configuration for tools.
 */
export interface FrontMcpCodeCallConfig {
  /**
   * Whether this tool can be used via CodeCall.
   * @default true
   */
  enabledInCodeCall?: boolean;

  /**
   * If true, this tool stays visible in `list_tools`
   * even when CodeCall is hiding most tools.
   * @default false
   */
  visibleInListTools?: boolean;
}

/**
 * Tool annotations that hint at tool behavior.
 * These map directly to MCP ToolAnnotations.
 */
export interface FrontMcpAnnotations {
  /**
   * A human-readable title for the tool.
   */
  title?: string;

  /**
   * If true, the tool does not modify its environment.
   * @default false
   */
  readOnlyHint?: boolean;

  /**
   * If true, the tool may perform destructive updates.
   * If false, the tool performs only additive updates.
   * (Meaningful only when readOnlyHint == false)
   * @default true
   */
  destructiveHint?: boolean;

  /**
   * If true, calling repeatedly with same args has no additional effect.
   * (Meaningful only when readOnlyHint == false)
   * @default false
   */
  idempotentHint?: boolean;

  /**
   * If true, tool may interact with external entities (open world).
   * If false, tool's domain is closed (e.g., memory tool).
   * @default true
   */
  openWorldHint?: boolean;
}

/**
 * FrontMCP extension schema for OpenAPI operations.
 * Add `x-frontmcp` to any operation to configure tool behavior.
 *
 * @example
 * ```yaml
 * x-frontmcp:
 *   annotations:
 *     readOnlyHint: true
 *     idempotentHint: true
 *   cache:
 *     ttl: 300
 *   codecall:
 *     enabledInCodeCall: true
 *     visibleInListTools: true
 *   tags:
 *     - users
 *     - public-api
 *   hideFromDiscovery: false
 * ```
 */
export interface FrontMcpExtension {
  /**
   * Tool annotations for AI behavior hints.
   */
  annotations?: FrontMcpAnnotations;

  /**
   * Cache configuration for response caching.
   */
  cache?: FrontMcpCacheConfig;

  /**
   * CodeCall-specific configuration.
   */
  codecall?: FrontMcpCodeCallConfig;

  /**
   * Tags/labels for categorization and filtering.
   */
  tags?: string[];

  /**
   * If true, hide tool from discovery/listing.
   * @default false
   */
  hideFromDiscovery?: boolean;

  /**
   * Usage examples for the tool.
   */
  examples?: Array<{
    description: string;
    input: Record<string, unknown>;
    output?: unknown;
  }>;
}

// ============================================================================
// Tool Transform Types
// ============================================================================

/**
 * How to generate tool descriptions from OpenAPI operations.
 * - 'summaryOnly': Use only the operation summary (default, current behavior)
 * - 'descriptionOnly': Use only the operation description
 * - 'combined': Combine summary and description (summary first, then description)
 * - 'full': Include summary, description, and operation ID
 */
export type DescriptionMode = 'summaryOnly' | 'descriptionOnly' | 'combined' | 'full';

/**
 * Transform configuration for modifying generated tools.
 * Can override or augment any tool property.
 */
export interface ToolTransform {
  /**
   * Override or transform the tool name.
   * - string: Replace the name entirely
   * - function: Transform the existing name
   */
  name?: string | ((originalName: string, tool: McpOpenAPITool) => string);

  /**
   * Override or transform the tool description.
   * - string: Replace the description entirely
   * - function: Transform with access to original description and tool metadata
   *
   * @example
   * ```typescript
   * // Combine summary and description
   * description: (original, tool) => {
   *   const summary = tool.metadata.operationSummary || '';
   *   const desc = tool.metadata.operationDescription || '';
   *   return summary && desc ? `${summary}\n\n${desc}` : original;
   * }
   * ```
   */
  description?: string | ((originalDescription: string, tool: McpOpenAPITool) => string);

  /**
   * Annotations to add or merge with existing tool annotations.
   * These hint at tool behavior for AI clients.
   *
   * @example
   * ```typescript
   * annotations: {
   *   readOnlyHint: true,      // Tool doesn't modify state
   *   openWorldHint: true,     // Tool interacts with external systems
   *   destructiveHint: false,  // Tool doesn't delete data
   *   idempotentHint: true,    // Repeated calls have same effect
   * }
   * ```
   */
  annotations?: ToolAnnotations;

  /**
   * UI configuration for the tool (forms, rendering hints).
   */
  ui?: ToolUIConfig;

  /**
   * If true, hide the tool from tool discovery/listing.
   * The tool can still be called directly.
   */
  hideFromDiscovery?: boolean;

  /**
   * Tags to add to the tool for categorization.
   */
  tags?: string[];

  /**
   * Usage examples to add to the tool.
   */
  examples?: ToolExample[];
}

/**
 * Tool transform configuration options.
 * Supports global, per-tool, and dynamic transforms.
 */
export interface ToolTransformOptions {
  /**
   * Global transforms applied to ALL tools.
   * Use for common patterns like adding readOnlyHint to all GET operations.
   */
  global?: ToolTransform;

  /**
   * Per-tool transforms keyed by tool name.
   * Takes precedence over global transforms for overlapping properties.
   */
  perTool?: Record<string, ToolTransform>;

  /**
   * Dynamic transform generator function.
   * Called for each tool to generate transforms programmatically.
   * Useful when transforms depend on tool metadata (e.g., HTTP method).
   *
   * @example
   * ```typescript
   * generator: (tool) => {
   *   // Mark all GET operations as read-only
   *   if (tool.metadata.method === 'get') {
   *     return {
   *       annotations: { readOnlyHint: true, destructiveHint: false },
   *     };
   *   }
   *   // Mark DELETE operations as destructive
   *   if (tool.metadata.method === 'delete') {
   *     return {
   *       annotations: { destructiveHint: true },
   *     };
   *   }
   *   return undefined;
   * }
   * ```
   */
  generator?: (tool: McpOpenAPITool) => ToolTransform | undefined;
}

// ============================================================================
// Schema Transform Types
// ============================================================================

/**
 * JSON Schema type for schema transforms.
 */
export type JsonSchemaType = {
  type?: string | string[];
  properties?: Record<string, JsonSchemaType>;
  items?: JsonSchemaType;
  required?: string[];
  title?: string;
  description?: string;
  [key: string]: unknown;
};

/**
 * Where to expose the output schema in tool definitions.
 * - 'definition': Include in tool outputSchema only (default)
 * - 'description': Include in tool description only (removes from outputSchema)
 * - 'both': Include in both definition and description
 */
export type OutputSchemaMode = 'definition' | 'description' | 'both';

/**
 * How to format schema when included in description.
 * - 'jsonSchema': Full JSON Schema as code block
 * - 'summary': Human-readable property list
 */
export type SchemaDescriptionMode = 'jsonSchema' | 'summary';

/**
 * Context for schema transform functions.
 */
export interface SchemaTransformContext {
  /** The OpenAPI tool being transformed */
  tool: McpOpenAPITool;
  /** Adapter options for reference */
  adapterOptions: OpenApiAdapterOptions;
}

/**
 * Context for schema description formatting.
 */
export interface SchemaDescriptionContext {
  /** The OpenAPI tool */
  tool: McpOpenAPITool;
  /** Adapter options for reference */
  adapterOptions: OpenApiAdapterOptions;
  /** The original tool description */
  originalDescription: string;
}

/**
 * Schema description formatter function.
 * Can be sync or async to support LLM-based generation.
 */
export type SchemaDescriptionFormatter = (
  schema: JsonSchemaType,
  ctx: SchemaDescriptionContext,
) => string | Promise<string>;

/**
 * Schema transform function type.
 */
export type SchemaTransformFn<T = JsonSchemaType> = (schema: T, ctx: SchemaTransformContext) => T;

/**
 * Input schema transform configuration.
 * Applied to tool inputSchema before tool list is returned.
 */
export interface InputSchemaTransformOptions {
  /** Global transform applied to all tools */
  global?: SchemaTransformFn<JsonSchemaType>;
  /** Per-tool transforms keyed by tool name */
  perTool?: Record<string, SchemaTransformFn<JsonSchemaType>>;
  /** Dynamic transform generator */
  generator?: (tool: McpOpenAPITool) => SchemaTransformFn<JsonSchemaType> | undefined;
}

/**
 * Output schema transform configuration.
 * Applied to tool outputSchema before tool list is returned.
 */
export interface OutputSchemaTransformOptions {
  /** Global transform applied to all tools */
  global?: SchemaTransformFn<JsonSchemaType | undefined>;
  /** Per-tool transforms keyed by tool name */
  perTool?: Record<string, SchemaTransformFn<JsonSchemaType | undefined>>;
  /** Dynamic transform generator */
  generator?: (tool: McpOpenAPITool) => SchemaTransformFn<JsonSchemaType | undefined> | undefined;
}

/**
 * Schema transform options for modifying input and output schema definitions.
 * These transforms are applied at fetch() time to modify tool definitions.
 */
export interface SchemaTransformOptions {
  /**
   * Transform input schema definition (what's returned in tool list).
   * Use for adding/removing/modifying input schema properties.
   */
  input?: InputSchemaTransformOptions;

  /**
   * Transform output schema definition (what's returned in tool list).
   * Use for adding/removing/modifying output schema properties.
   */
  output?: OutputSchemaTransformOptions;
}

/**
 * Output schema options controlling where and how output schema is exposed.
 */
export interface OutputSchemaOptions {
  /**
   * Where to expose output schema.
   * - 'definition': Include in tool outputSchema only (default)
   * - 'description': Include in tool description only (removes from outputSchema)
   * - 'both': Include in both definition and description
   * @default 'definition'
   */
  mode?: OutputSchemaMode;

  /**
   * How to format schema when included in description.
   * Only used when mode is 'description' or 'both'.
   * @default 'summary'
   */
  descriptionFormat?: SchemaDescriptionMode;

  /**
   * Custom formatter for schema description.
   * Can be async to support LLM-based generation.
   * If not provided, uses built-in formatters based on descriptionFormat.
   */
  descriptionFormatter?: SchemaDescriptionFormatter;
}

// ============================================================================
// Output Transform Types (Data Transforms at Execution Time)
// ============================================================================

/**
 * Context available for pre-tool output transforms (before createOpenApiTool).
 * Applied during fetch() in the adapter to the McpOpenAPITool definitions.
 */
export interface PreToolTransformContext {
  /** The OpenAPI tool being transformed */
  tool: McpOpenAPITool;
  /** Adapter options for reference */
  adapterOptions: OpenApiAdapterOptions;
}

/**
 * Context available for post-tool output transforms (at execution time).
 * Applied after API response is received in createOpenApiTool.
 */
export interface PostToolTransformContext {
  /** FrontMCP request context */
  ctx: FrontMcpContext;
  /** The OpenAPI tool that was executed */
  tool: McpOpenAPITool;
  /** HTTP status code */
  status: number;
  /** Whether response was successful */
  ok: boolean;
  /** Adapter options for reference */
  adapterOptions: OpenApiAdapterOptions;
}

/**
 * Pre-tool output transform - modifies McpOpenAPITool before FrontMCP wrapping.
 * Use for modifying outputSchema, description, or other metadata.
 */
export interface PreToolTransform {
  /**
   * Transform the output schema definition.
   * Return modified schema or undefined to remove the schema.
   */
  transformSchema?: (
    outputSchema: JsonSchemaType | undefined,
    ctx: PreToolTransformContext,
  ) => JsonSchemaType | undefined;

  /**
   * Transform the tool description with output schema info.
   * Return modified description.
   */
  transformDescription?: (
    description: string,
    outputSchema: JsonSchemaType | undefined,
    ctx: PreToolTransformContext,
  ) => string;
}

/**
 * Post-tool output transform - modifies API response at execution time.
 * Use for filtering, reshaping, or enriching response data.
 */
export interface PostToolTransform {
  /**
   * Transform the response data before returning to MCP client.
   * Receives the parsed response and returns transformed response.
   *
   * @param data - Response data from API (or undefined for empty responses)
   * @param ctx - Transform context with request info
   * @returns Transformed data
   */
  transform: (data: unknown, ctx: PostToolTransformContext) => unknown | Promise<unknown>;

  /**
   * Optional filter - if returns false, transform is skipped.
   * Use to apply transform only to specific tools or responses.
   */
  filter?: (ctx: PostToolTransformContext) => boolean;
}

/**
 * Data transform configuration options.
 * Applied at execution time for response data manipulation.
 *
 * Note: For schema definition transforms, use `schemaTransforms` option.
 * For output schema display options, use `outputSchema` option.
 */
export interface DataTransformOptions {
  /**
   * Pre-tool transforms applied to McpOpenAPITool definitions.
   * Applied during fetch() before createOpenApiTool() wrapping.
   * Use for custom schema or description modifications beyond schemaTransforms.
   */
  preToolTransforms?: {
    /** Global transform applied to all tools */
    global?: PreToolTransform;
    /** Per-tool transforms keyed by tool name */
    perTool?: Record<string, PreToolTransform>;
    /** Dynamic transform generator */
    generator?: (tool: McpOpenAPITool) => PreToolTransform | undefined;
  };

  /**
   * Post-tool transforms applied to API responses at execution time.
   * Use for filtering, reshaping, or enriching response data.
   */
  postToolTransforms?: {
    /** Global transform applied to all responses */
    global?: PostToolTransform;
    /** Per-tool transforms keyed by tool name */
    perTool?: Record<string, PostToolTransform>;
    /** Dynamic transform generator */
    generator?: (tool: McpOpenAPITool) => PostToolTransform | undefined;
  };
}

// ============================================================================
// Extended Metadata Types (internal)
// ============================================================================

/**
 * Extended tool metadata that includes adapter-specific fields.
 * This extends the base ToolMetadata from mcp-from-openapi with
 * fields used for transforms and extensions.
 */
export interface ExtendedToolMetadata extends ToolMetadata {
  /**
   * Adapter-specific runtime configuration.
   * Contains transforms and other metadata added during tool processing.
   */
  adapter?: {
    /** Input transforms to apply at request time */
    inputTransforms?: ToolInputTransform[];
    /** Tool transform configuration */
    toolTransform?: ToolTransform;
    /** Security schemes that are included in tool input (user provides) */
    securitySchemesInInput?: string[];
    /** Security schemes resolved from context (authProviderMapper, etc.) */
    securitySchemesFromContext?: string[];
    /** Pre-tool output transform configuration */
    preToolTransform?: PreToolTransform;
    /** Post-tool output transform to apply at runtime */
    postToolTransform?: PostToolTransform;
  };
}

/**
 * McpOpenAPITool with extended metadata type.
 * Use this type when accessing adapter-extended metadata.
 */
export interface ExtendedMcpOpenAPITool extends Omit<McpOpenAPITool, 'metadata'> {
  metadata: ExtendedToolMetadata;
}

interface BaseOptions {
  /**
   * The name of the adapter.
   * This is used to identify the adapter in the MCP configuration.
   * Also used to prefix tools if conflicted with other adapters in the same app.
   */
  name: string;

  /**
   * The base URL of the API.
   * This is used to construct the full URL for each request.
   * For example, if the API is hosted at https://api.example.com/v1,
   * the baseUrl should be set to https://api.example.com/v1.
   * This overrides the baseUrl in LoadOptions.
   */
  baseUrl: string;

  /**
   * Additional headers to be sent with each request.
   * This can be used to set authentication headers,
   * such as Authorization or API Key.
   */
  additionalHeaders?: Record<string, string>;

  /**
   * This can be used to map request information to specific
   * headers as required by the API.
   * For example, mapping tenantId from authenticated session payload to
   * a specific header, this key will be hidden to mcp clients
   * and filled by the adapter before sending the request to the API.
   * @param ctx - FrontMCP request context with authInfo, sessionId, traceId, etc.
   * @param headers
   */
  headersMapper?: (ctx: FrontMcpContext, headers: Headers) => Headers;

  /**
   * This can be used to map request information to specific
   * body values as required by the API.
   * For example, mapping tenantId from authenticated session payload to
   * a specific property in the body, this key will be hidden to mcp clients
   * and filled by the adapter before sending the request to the API.
   *
   * It gets the body before it is serialized, and what it returns is sent in the media type of the operation: as JSON,
   * as a form (`application/x-www-form-urlencoded`, `multipart/form-data`), or as text. It is not called for a request
   * without a body.
   *
   * @param ctx - FrontMCP request context with authInfo, sessionId, traceId, etc.
   * @param body - An object of the body's properties, or for a body that is a list or a text, that list or text
   * @returns The body to send, with a file as a `Blob`, a `File` or its bytes, or `undefined` for none
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mapper names the type of the bodies it gets
  bodyMapper?: (ctx: FrontMcpContext, body: any) => unknown;

  /**
   * Custom security resolver for resolving authentication from context.
   * This allows you to map different auth providers to different tools/security schemes.
   *
   * Use this when:
   * - You have multiple auth providers (e.g., GitHub OAuth, Google OAuth, API keys)
   * - Different tools need different authentication
   * - You need custom logic to select the right auth provider
   *
   * @example
   * ```typescript
   * securityResolver: (tool, ctx) => {
   *   const authInfo = ctx.authInfo;
   *   // Use GitHub token for GitHub API tools
   *   if (tool.name.startsWith('github_')) {
   *     return { jwt: authInfo.user?.githubToken };
   *   }
   *   // Use Google token for Google API tools
   *   if (tool.name.startsWith('google_')) {
   *     return { jwt: authInfo.user?.googleToken };
   *   }
   *   // Default to main JWT token
   *   return { jwt: authInfo.token };
   * }
   * ```
   */
  securityResolver?: (tool: McpOpenAPITool, ctx: FrontMcpContext) => SecurityContext | Promise<SecurityContext>;

  /**
   * Map security scheme names to auth provider extractors.
   * This allows different security schemes to use different auth providers.
   *
   * Use this when your OpenAPI spec has multiple security schemes
   * and each should use a different auth provider from the context.
   *
   * @example
   * ```typescript
   * authProviderMapper: {
   *   // GitHub OAuth security scheme
   *   'GitHubAuth': (ctx) => ctx.authInfo.user?.githubToken,
   *   // Google OAuth security scheme
   *   'GoogleAuth': (ctx) => ctx.authInfo.user?.googleToken,
   *   // API Key security scheme
   *   'ApiKeyAuth': (ctx) => ctx.authInfo.user?.apiKey,
   * }
   * ```
   */
  authProviderMapper?: Record<string, (ctx: FrontMcpContext) => string | undefined>;

  /**
   * Static authentication configuration when not using dynamic auth from context.
   * Useful for server-to-server APIs with static credentials.
   *
   * With an `authProviderMapper`, it fills every credential no mapper function returned (a mapped
   * value wins), so the caller's token (`passthroughCallerToken`) is never used alongside it.
   *
   * @example
   * ```typescript
   * staticAuth: {
   *   jwt: process.env.API_JWT_TOKEN,
   *   apiKey: process.env.API_KEY,
   * }
   * ```
   */
  staticAuth?: Partial<SecurityContext>;

  /**
   * Forward the MCP client's own bearer token (`ctx.authInfo.token`) to the API when no other
   * credential source (`authProviderMapper`, `staticAuth`) supplied a credential.
   *
   * Off by default: the caller's token was issued for this MCP server, and sending it to another
   * service is token passthrough, which the MCP specification forbids. Without this option an
   * operation that requires authentication fails when the adapter has no credential for it.
   * Enable it only when the API is meant to accept the same token (same issuer and audience).
   * The token is sent as the bearer token (`jwt`), so it fills only HTTP bearer schemes: it also
   * covers such a scheme when it has no `authProviderMapper` entry (otherwise refused at startup),
   * and an operation whose schemes are all of other types (API key, basic, OAuth2, OpenID
   * Connect) still fails with `Authentication required for tool '…'`.
   *
   * @default false
   */
  passthroughCallerToken?: boolean;

  /**
   * Options for loading the OpenAPI specification.
   *
   * SSRF protection for the spec URL (and external `$ref` resolution) is
   * configured via `loadOptions.refResolution` — see the README of
   * `@frontmcp/adapter-openapi`. As of `mcp-from-openapi` 2.5.0 the guard resolves DNS and
   * re-validates redirect hops; `allowedHosts` / `blockedHosts` /
   * `allowInternalIPs` apply to both the spec URL and `$ref`s.
   *
   * External `$ref`s (to another document or file) are left unresolved unless
   * `loadOptions.refResolution` is set; the adapter then warns once, naming them.
   *
   * @see LoadOptions from mcp-from-openapi
   */
  loadOptions?: Omit<LoadOptions, 'baseUrl'>; // baseUrl is in BaseOptions

  /**
   * Options for generating tools from the OpenAPI specification
   * @see GenerateOptions from mcp-from-openapi
   */
  generateOptions?: OpenApiGenerateOptions;

  /**
   * Specify which security schemes should be included in the tool's input schema.
   * Use this for per-scheme control over authentication handling.
   *
   * - Schemes in this list → included in input (user/AI provides the value)
   * - Schemes NOT in this list → resolved from context (authProviderMapper, staticAuth, etc.)
   *
   * This allows hybrid authentication where some schemes come from user input
   * and others come from the session/context.
   *
   * @example
   * ```typescript
   * // OpenAPI spec has: GitHubAuth (Bearer), ApiKeyAuth (API key)
   * // You want: GitHubAuth from session, ApiKeyAuth from user input
   *
   * const adapter = new OpenapiAdapter({
   *   name: 'my-api',
   *   baseUrl: 'https://api.example.com',
   *   spec: mySpec,
   *
   *   // ApiKeyAuth will be in tool input schema
   *   securitySchemesInInput: ['ApiKeyAuth'],
   *
   *   // GitHubAuth will be resolved from context
   *   authProviderMapper: {
   *     'GitHubAuth': (ctx) => ctx.authInfo?.user?.githubToken,
   *   },
   * });
   * ```
   */
  securitySchemesInInput?: string[];

  /**
   * Input schema transforms for hiding inputs and injecting values at request time.
   *
   * Use cases:
   * - Hide tenant headers from AI/users and inject from session
   * - Hide internal correlation IDs and inject from environment
   * - Remove API-internal fields that should be computed server-side
   *
   * @example
   * ```typescript
   * inputTransforms: {
   *   global: [
   *     { inputKey: 'X-Tenant-Id', inject: ({ ctx }) => ctx.authInfo.user?.tenantId },
   *   ],
   *   perTool: {
   *     'createUser': [
   *       { inputKey: 'createdBy', inject: ({ ctx }) => ctx.authInfo.user?.email },
   *     ],
   *   },
   *   generator: (tool) => {
   *     if (['post', 'put', 'patch'].includes(tool.metadata.method)) {
   *       return [{ inputKey: 'X-Correlation-Id', inject: () => crypto.randomUUID() }];
   *     }
   *     return [];
   *   },
   * }
   * ```
   */
  inputTransforms?: InputTransformOptions;

  /**
   * Tool transforms for modifying generated tools (description, annotations, UI, etc.).
   *
   * Use cases:
   * - Add annotations (readOnlyHint, openWorldHint) based on HTTP method
   * - Override tool descriptions with combined summary + description
   * - Add UI configuration for tool forms
   * - Hide internal tools from discovery
   *
   * @example
   * ```typescript
   * toolTransforms: {
   *   global: {
   *     annotations: { openWorldHint: true },
   *   },
   *   perTool: {
   *     'createUser': {
   *       annotations: { destructiveHint: false },
   *       tags: ['user-management'],
   *     },
   *   },
   *   generator: (tool) => {
   *     if (tool.metadata.method === 'get') {
   *       return { annotations: { readOnlyHint: true } };
   *     }
   *     if (tool.metadata.method === 'delete') {
   *       return { annotations: { destructiveHint: true } };
   *     }
   *     return undefined;
   *   },
   * }
   * ```
   */
  toolTransforms?: ToolTransformOptions;

  /**
   * How to generate tool descriptions from OpenAPI operations.
   * - 'summaryOnly': Use only summary (default)
   * - 'descriptionOnly': Use only description
   * - 'combined': Summary followed by description
   * - 'full': Summary, description, and operation details
   *
   * @default 'summaryOnly'
   */
  descriptionMode?: DescriptionMode;

  /**
   * Schema transforms for modifying input and output schema definitions.
   * Applied at fetch() time before tools are registered.
   *
   * Use cases:
   * - Add/remove/modify input schema properties
   * - Transform output schema for AI understanding
   * - Simplify complex schemas
   *
   * @example
   * ```typescript
   * schemaTransforms: {
   *   input: {
   *     global: (schema) => ({ ...schema, additionalProperties: false }),
   *   },
   *   output: {
   *     perTool: {
   *       'getUser': (schema) => ({
   *         type: 'object',
   *         properties: { id: { type: 'string' }, name: { type: 'string' } },
   *       }),
   *     },
   *   },
   * }
   * ```
   */
  schemaTransforms?: SchemaTransformOptions;

  /**
   * Output schema options controlling where and how output schema is exposed.
   *
   * Use cases:
   * - Move output schema to description for AI readability
   * - Use custom formatter (including LLM-based) for schema description
   *
   * @example
   * ```typescript
   * outputSchema: {
   *   mode: 'description', // Move to description, remove from definition
   *   descriptionFormat: 'summary', // Human-readable format
   *   descriptionFormatter: async (schema, ctx) => {
   *     // Custom LLM-based description generation
   *     return await generateSchemaDescription(schema);
   *   },
   * }
   * ```
   */
  outputSchema?: OutputSchemaOptions;

  /**
   * Data transforms for modifying API responses at execution time.
   *
   * Use cases:
   * - Transform or filter API responses before returning
   * - Reshape response data for MCP client consumption
   * - Custom pre-tool description/schema modifications
   *
   * @example
   * ```typescript
   * dataTransforms: {
   *   postToolTransforms: {
   *     perTool: {
   *       'listUsers': {
   *         transform: (data) => (data as any)?.users ?? data,
   *       },
   *     },
   *   },
   * }
   * ```
   */
  dataTransforms?: DataTransformOptions;

  /**
   * Logger instance for adapter diagnostics.
   * Optional - if not provided, the SDK will inject it automatically via setLogger().
   */
  logger?: FrontMcpLogger;

  /**
   * Timeout for HTTP requests in milliseconds.
   * If a request takes longer than this, it will be aborted.
   * @default 30000 (30 seconds)
   */
  requestTimeoutMs?: number;

  /**
   * Maximum request body size in bytes, of the body as it is sent: a form with its boundaries, a text in UTF-8.
   * Requests with bodies larger than this will be rejected before sending.
   * @default 10485760 (10MB)
   */
  maxRequestSize?: number;

  /**
   * Maximum response size in bytes.
   * Responses larger than this will be rejected.
   * The check is performed first on Content-Length header (if present),
   * then on actual response size.
   * @default 10485760 (10MB)
   */
  maxResponseSize?: number;

  /**
   * Accept a `/` in the value of a path parameter and send it as `%2F`, for an API whose ids contain one
   * (`group/project`, `@scope/package`). Without it such a value fails the call with `INVALID_PATH_PARAMETER` and
   * nothing is sent. A `\` and an empty, `.` or `..` segment are refused either way.
   * @default false
   */
  allowPathSlashes?: boolean;

  /**
   * Polling configuration for auto-updating tools when the OpenAPI spec changes.
   * Only applicable when using `url` option (not `spec`).
   *
   * When enabled, the adapter will poll the OpenAPI spec URL at the specified interval,
   * detect changes via content-hash or ETag, and automatically rebuild tools.
   *
   * @example
   * ```typescript
   * new OpenapiAdapter({
   *   name: 'my-api',
   *   url: 'https://api.example.com/openapi.json',
   *   baseUrl: 'https://api.example.com',
   *   polling: {
   *     enabled: true,
   *     intervalMs: 60000,       // Poll every minute
   *     unhealthyThreshold: 5,   // Mark unhealthy after 5 failures
   *   },
   * });
   * ```
   */
  polling?: SpecPollerOptions & { enabled: boolean };
}

interface SpecOptions extends BaseOptions {
  /**
   * The OpenAPI specification as a JSON object.
   *
   * Accepts:
   * - `OAS30.OpenAPIObject` (typed, from `openapi-spec`)
   * - `OAS31.OpenAPIObject` (typed, from `openapi-spec`)
   * - `OAS32.OpenAPIObject` (typed, from `openapi-spec`)
   * - Plain object from `import spec from './openapi.json'`
   *
   * @example
   * ```typescript
   * // From typed constant
   * import type { OAS30 } from 'openapi-spec';
   * const spec: OAS30.OpenAPIObject = { ... };
   * new OpenapiAdapter({ spec, ... })
   *
   * // From JSON import
   * import openapiJson from './my-openapi.json';
   * new OpenapiAdapter({ spec: openapiJson, ... })
   * ```
   */
  spec: OAS30.OpenAPIObject | OAS31.OpenAPIObject | OAS32.OpenAPIObject | object;
}

interface UrlOptions extends BaseOptions {
  /**
   * Where the OpenAPI specification is read from: an `http(s)` URL, a `file:` URL, or a local file
   * path (absolute, or relative to the working directory; Node only). A `$ref` to another file next
   * to a local spec is resolved only with `file` in `loadOptions.refResolution.allowedProtocols`.
   * Polling (`polling`) needs an `http(s)` URL.
   */
  url: string;
}

export type OpenApiAdapterOptions = SpecOptions | UrlOptions;
