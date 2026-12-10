import { requireOptionalModule } from '../scope/optional-dependency.util';

// `#observability` on Node: @frontmcp/observability, required on first use where a bundler still sees it.
export function requireObservability<T>(): T {
  return requireOptionalModule<T>('@frontmcp/observability', () => require('@frontmcp/observability'));
}
