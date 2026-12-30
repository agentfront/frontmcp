/**
 * @frontmcp/adapters - Deprecated in 2.0, and still working. Import from the packages it re-exports:
 *
 * - @frontmcp/adapter-openapi
 * - @frontmcp/skill-bundles (here, `@frontmcp/adapters/skills`)
 */

export * from '@frontmcp/adapter-openapi';
// `export *` can't mark a name as deprecated, a named export can
export {
  /** @deprecated Import it from `@frontmcp/adapter-openapi`. `@frontmcp/adapters` still works in 2.0. */
  OpenapiAdapter,
} from '@frontmcp/adapter-openapi';
