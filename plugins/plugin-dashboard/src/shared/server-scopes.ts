import type { ScopeEntry } from '@frontmcp/sdk';

/** The part of a provider registry that leads to the server's scopes; its parent has no public accessor. */
interface ProvidersWithParent {
  parentProviders?: ProvidersWithParent;
  getRegistries?: (name: 'ScopeRegistry') => Array<{ getScopes(): ScopeEntry[] }> | undefined;
}

/**
 * Every scope of the server `scope` belongs to, except the dashboard's own: the one of the server's endpoint, and the
 * one of each app with an endpoint of its own. `scope` alone when the server's registry of scopes can't be reached.
 */
export function serverScopesOf(scope: ScopeEntry): ScopeEntry[] {
  try {
    // The dashboard has a scope of its own, so the registry is found on the way up from it
    let providers: ProvidersWithParent | undefined = scope.providers as unknown as ProvidersWithParent;
    while (providers) {
      const [scopeRegistry] = providers.getRegistries?.('ScopeRegistry') ?? [];
      if (scopeRegistry) return scopeRegistry.getScopes().filter(({ id }) => id !== 'dashboard');
      providers = providers.parentProviders;
    }
  } catch {
    // Falls back to the given scope
  }
  return [scope];
}

/**
 * The scopes of the server that verify a caller as `scope` does: those with the same `auth`. An app that declares its
 * own `auth` has callers of its own, so a caller of `scope` is nobody there.
 */
export function scopesWithSameCallers(scope: ScopeEntry): ScopeEntry[] {
  return serverScopesOf(scope).filter(({ metadata }) => metadata.auth === scope.metadata.auth);
}
