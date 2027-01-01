export { default, default as OpenapiAdapter } from './openapi.adapter';
export * from './openapi.types';
export * from './openapi.spec-utils';
export type {
  BuildRequestOptions,
  OpenApiResponse,
  RequestConfig,
  RequestHead,
  ParseResponseOptions,
} from './openapi.utils';
export { buildRequest, parseResponse, applyAdditionalHeaders } from './openapi.utils';
export { encodeBody } from './openapi.request-body';
export { isReservedHeader } from './openapi.header-names';
export { withRequiredDefaults } from './openapi.request-input';
export {
  createSecurityContextFromAuth,
  resolveToolSecurity,
  extractSecuritySchemes,
  validateSecurityConfiguration,
  type SecuritySchemeInfo,
  type SecurityValidationResult,
} from './openapi.security';
export {
  checkValue,
  compileAnswerCheck,
  compileSchemaCheck,
  countSchemaCheck,
  SchemaPartsError,
  SchemaPartsMeter,
  uncheckedSchemaKeywords,
  type CheckedAnswer,
  type CheckedValue,
  type CountedSchema,
  type SchemaCheck,
  type SchemaProblem,
  type ValueCheckOptions,
} from './openapi.schema-check';
export { textOfProblems, type ProblemTextOptions } from './openapi.problem-text';
export { HIGHEST_CHECK_STEPS, MAX_CHECK_STEPS, MOST_PROPERTIES } from './openapi.check-work';
export { OpenApiSpecPoller } from './openapi-spec-poller';
export * from './openapi-spec-poller.types';
export { OpenAPIFetchError, OpenApiRedirectNotFollowedError, OpenApiUpstreamError } from './openapi.errors';

/**
 * Forward type re-exports from `mcp-from-openapi` so downstream consumers
 * (e.g. `@frontmcp/plugin-skilled-openapi`) can build OpenAPI runtime calls
 * via `buildRequest` / `parseResponse` / `resolveToolSecurity` without taking
 * a direct dependency on the upstream package.
 */
export type {
  McpOpenAPITool,
  ParameterMapper,
  ParameterLocation,
  ToolMetadata as OpenApiToolMetadata,
  HTTPMethod,
} from 'mcp-from-openapi';
export type { SecurityContext, SecurityResolver } from 'mcp-from-openapi';
