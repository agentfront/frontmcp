/**
 * `@frontmcp/adapter-openapi/output-schema`: what `@frontmcp/skill-bundles` uses of the adapter, `outputSchemaOf` and
 * the header names no argument sets, without the adapter itself: a bundle of that package does not hold
 * `OpenapiAdapter`.
 */
export { isReservedHeader, withoutReservedInputs } from './openapi.header-names';
export { outputSchemaOf } from './openapi.output-schema';
