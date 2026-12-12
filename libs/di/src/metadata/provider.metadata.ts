/**
 * Provider metadata types and scope definitions.
 */

/**
 * Provider lifetime scope semantics.
 *
 * - GLOBAL: Singleton, shared across all requests
 * - CONTEXT: Per-context instance (combines session + request data)
 *
 * `SESSION` and `REQUEST`, aliases of `CONTEXT`, are removed in 2.0 (BC2-180).
 */
export enum ProviderScope {
  /** Singleton, shared across all requests */
  GLOBAL = 'global',
  /** Per-context instance (unified session + request scope) */
  CONTEXT = 'context',
}

/** What a provider scope other than `GLOBAL` or `CONTEXT` is refused with (BC2-180). */
export const PROVIDER_SCOPE_REFUSAL =
  "scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT";

/** Whether `scope` is one the registries build: `GLOBAL`, `CONTEXT`, or unset (`GLOBAL`). */
export function isProviderScope(scope: unknown): boolean {
  return scope == null || scope === ProviderScope.GLOBAL || scope === ProviderScope.CONTEXT;
}

/**
 * Declarative metadata describing a provider.
 */
export interface ProviderMetadata {
  /**
   * Unique identifier for the provider.
   */
  id?: string;

  /** Name shown in logs and errors; `@frontmcp/sdk` names a provider without one after its token. */
  name?: string;

  /**
   * Optional description of what the provider does.
   */
  description?: string;

  /**
   * Lifetime scope for the provider.
   * @default ProviderScope.GLOBAL
   */
  scope?: ProviderScope;
}
