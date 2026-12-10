import { requireOptionalModule } from '../scope/optional-dependency.util';

// `#observability` on Node: @frontmcp/observability, required on first use where a bundler still sees it.
export function requireObservability<T>(): T {
  return requireOptionalModule<T>('@frontmcp/observability', () => require('@frontmcp/observability'));
}

/** Where @frontmcp/observability resolves from, to tell a missing package from one that fails to load. */
export function resolveObservability(): string {
  return require.resolve('@frontmcp/observability');
}
