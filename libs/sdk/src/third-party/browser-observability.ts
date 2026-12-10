import { requireOptionalModule } from '../scope/optional-dependency.util';

// `#observability` in browser and worker builds: only a registered copy, as a bundled one would import @frontmcp/sdk mid-load (#1944).
export function requireObservability<T>(): T {
  return requireOptionalModule<T>('@frontmcp/observability', () => {
    throw new Error("Cannot find module '@frontmcp/observability'");
  });
}

/** Browser and worker builds resolve no package: without a registered copy, it is not installed. */
export function resolveObservability(): string {
  throw new Error("Cannot find module '@frontmcp/observability'");
}
