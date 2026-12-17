import {
  detectSpecVersion,
  listOperations,
  resolveOperationLayout,
  type OpenAPIDocument,
  type OperationObject,
  type SecurityRequirementObject,
  type SecuritySchemeObject,
} from 'openapi-spec';

/**
 * Options for forcing security on OpenAPI operations
 */
export interface ForceSecurityOptions {
  /**
   * Security scheme name to add/override.
   * @default 'BearerAuth'
   */
  schemeName?: string;

  /**
   * Security scheme type.
   * - 'bearer': HTTP Bearer authentication (JWT)
   * - 'apiKey': API Key authentication
   * - 'basic': HTTP Basic authentication
   * @default 'bearer'
   */
  schemeType?: 'bearer' | 'apiKey' | 'basic';

  /**
   * For apiKey type: where to send the API key.
   * @default 'header'
   */
  apiKeyIn?: 'header' | 'query' | 'cookie';

  /**
   * For apiKey type: the name of the header/query/cookie.
   * @default 'X-API-Key'
   */
  apiKeyName?: string;

  /**
   * Apply security only to these operation IDs.
   * If not specified, applies to all operations.
   */
  operations?: string[];

  /**
   * Description for the security scheme.
   */
  description?: string;
}

/**
 * Deep clone an object to avoid mutating the original.
 */
function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/** The operations the document's version defines, only those `operationIds` names when it is given. */
function selectOperations(document: OpenAPIDocument, operationIds?: string[]): OperationObject[] {
  const layout = resolveOperationLayout(detectSpecVersion(document));
  const wantedIds = operationIds ? new Set(operationIds) : undefined;
  const selected: OperationObject[] = [];
  for (const pathItem of Object.values(document.paths ?? {})) {
    for (const { operation } of listOperations(pathItem, { layout }).operations) {
      const isWanted =
        !wantedIds || (typeof operation.operationId === 'string' && wantedIds.has(operation.operationId));
      if (isWanted) selected.push(operation);
    }
  }
  return selected;
}

/**
 * Modify OpenAPI spec to force JWT/Bearer security on operations.
 * Returns a new spec object (does not mutate input).
 *
 * The scheme is added as one more alternative to an operation's own `security` list, so an operation
 * that already accepts another scheme still accepts it; a requirement that combines the scheme with
 * others does not count as that alternative. An operation without its own list, which uses the
 * document's requirements, gets the scheme as its only requirement. To make the scheme the only one
 * everywhere, clear those operations first with `removeSecurityFromOperations`.
 *
 * Every operation the document's version defines is covered: on OpenAPI 3.2 also the `query`
 * operations and those under `additionalOperations`.
 *
 * @param spec - Original OpenAPI specification
 * @param options - Security configuration options
 * @returns A copy of the specification with security applied
 *
 * @example
 * ```typescript
 * import { forceJwtSecurity } from '@frontmcp/adapters/openapi';
 *
 * // Force Bearer auth on all operations
 * const securedSpec = forceJwtSecurity(originalSpec);
 *
 * // Force Bearer auth with custom scheme name
 * const securedSpec = forceJwtSecurity(originalSpec, {
 *   schemeName: 'JWTAuth',
 *   description: 'JWT Bearer token authentication'
 * });
 *
 * // Force auth on specific operations only
 * const securedSpec = forceJwtSecurity(originalSpec, {
 *   operations: ['createUser', 'updateUser', 'deleteUser']
 * });
 *
 * // Force API Key auth
 * const securedSpec = forceJwtSecurity(originalSpec, {
 *   schemeName: 'ApiKeyAuth',
 *   schemeType: 'apiKey',
 *   apiKeyIn: 'header',
 *   apiKeyName: 'X-API-Key'
 * });
 * ```
 */
export function forceJwtSecurity(spec: OpenAPIDocument, options: ForceSecurityOptions = {}): OpenAPIDocument {
  // Clone spec to avoid mutation
  const result = deepClone(spec);

  const {
    schemeName = 'BearerAuth',
    schemeType = 'bearer',
    apiKeyIn = 'header',
    apiKeyName = 'X-API-Key',
    operations,
    description,
  } = options;

  // Ensure components.securitySchemes exists
  if (!result.components) {
    result.components = {};
  }
  if (!result.components.securitySchemes) {
    result.components.securitySchemes = {};
  }

  // Build security scheme based on type
  let securityScheme: SecuritySchemeObject;

  switch (schemeType) {
    case 'bearer':
      securityScheme = {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: description ?? 'JWT Bearer token authentication',
      };
      break;

    case 'apiKey':
      securityScheme = {
        type: 'apiKey',
        in: apiKeyIn,
        name: apiKeyName,
        description: description ?? `API Key authentication via ${apiKeyIn}`,
      };
      break;

    case 'basic':
      securityScheme = {
        type: 'http',
        scheme: 'basic',
        description: description ?? 'HTTP Basic authentication',
      };
      break;

    default:
      throw new Error(`Unsupported scheme type: ${schemeType}`);
  }

  // Add/override the security scheme
  result.components.securitySchemes[schemeName] = securityScheme;

  // Build security requirement
  const securityRequirement: SecurityRequirementObject = {
    [schemeName]: [],
  };

  for (const operation of selectOperations(result, operations)) {
    // An operation with its own list keeps those alternatives; one without gets the scheme alone
    if (!operation.security) {
      operation.security = [];
    }

    const hasStandaloneRequirement = operation.security.some((requirement) => {
      const requiredSchemes = Object.keys(requirement);
      return requiredSchemes.length === 1 && requiredSchemes[0] === schemeName;
    });

    if (!hasStandaloneRequirement) {
      operation.security.push(securityRequirement);
    }
  }

  return result;
}

/**
 * Remove security requirements from specific operations.
 * Returns a new spec object (does not mutate input).
 *
 * @param spec - Original OpenAPI specification
 * @param operations - Operation IDs to remove security from. If not specified, removes from all.
 * @returns A copy of the specification
 */
export function removeSecurityFromOperations(spec: OpenAPIDocument, operations?: string[]): OpenAPIDocument {
  // Clone spec to avoid mutation
  const result = deepClone(spec);

  for (const operation of selectOperations(result, operations)) {
    operation.security = [];
  }

  return result;
}
