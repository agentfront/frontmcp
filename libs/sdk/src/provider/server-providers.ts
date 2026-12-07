import { depsOfClass, ProviderKind, ProviderScope, tokenName, type Token } from '@frontmcp/di';

import type { ProviderRecord, ProviderType } from '../common';
import { PerEndpointProviderError, ServerProviderScopeTokenError } from '../errors';
import { normalizeProvider } from './provider.utils';

/** Whether a provider record asks for one instance per endpoint (`perEndpoint: true` on `@FrontMcp({ providers })`). */
export function isPerEndpoint(rec: ProviderRecord): boolean {
  return (rec.metadata as { perEndpoint?: boolean } | undefined)?.perEndpoint === true;
}

/** The provider's lifetime, GLOBAL unless it says otherwise (SESSION and REQUEST are CONTEXT). */
function scopeOf(rec: ProviderRecord): ProviderScope {
  return rec.metadata?.scope ?? ProviderScope.GLOBAL;
}

/** Each token's last declaration, where its first stood: a later declaration replaces an earlier one, as in 1.x. */
function lastDeclarations(list: readonly ProviderType[]): Array<{ item: ProviderType; rec: ProviderRecord }> {
  const byToken = new Map<Token, { item: ProviderType; rec: ProviderRecord }>();
  for (const item of list) {
    const rec = normalizeProvider(item);
    byToken.set(rec.provide, { item, rec });
  }
  return [...byToken.values()];
}

/**
 * A server's providers (`@FrontMcp({ providers })`) by where they are built: `shared` once for the server, before any
 * endpoint, and `perEndpoint` in each endpoint's scope. A provider built per request (CONTEXT-scoped) stays in each
 * endpoint's scope, which builds it per request as before; so does one marked `perEndpoint: true`. `framework` holds
 * those that provide a token each scope provides itself (`frameworkTokens`): the scope's own wins, as in 1.x. A token
 * declared twice is split by its last declaration only.
 */
export function splitServerProviders(
  list: readonly ProviderType[],
  frameworkTokens: readonly Token[] = [],
): { shared: ProviderType[]; perEndpoint: ProviderType[]; framework: ProviderType[] } {
  const framework = new Set(frameworkTokens);
  const split = { shared: [] as ProviderType[], perEndpoint: [] as ProviderType[], framework: [] as ProviderType[] };
  for (const { item, rec } of lastDeclarations(list)) {
    if (framework.has(rec.provide)) split.framework.push(item);
    else if (scopeOf(rec) === ProviderScope.GLOBAL && !isPerEndpoint(rec)) split.shared.push(item);
    else split.perEndpoint.push(item);
  }
  return split;
}

/** Every token a provider record asks for when it is built: a class's constructor parameters, a factory's `inject`. */
function injectedTokens(rec: ProviderRecord): Token[] {
  switch (rec.kind) {
    case ProviderKind.FACTORY:
      return [...rec.inject()];
    case ProviderKind.CLASS:
      return depsOfClass(rec.useClass, 'discovery');
    case ProviderKind.CLASS_TOKEN:
      return depsOfClass(rec.provide, 'discovery');
    default:
      return [];
  }
}

/**
 * Refuse, before anything is built, a shared server provider that injects a token each endpoint builds for itself:
 * one of `endpointTokens` (the scope's own: `Scope`, `ScopeEntry`, `FrontMcpContextStorage`, ...) or a server provider
 * that stays per endpoint. The error names the provider, the token and both fixes.
 */
export function assertSharedServerProviders(
  shared: readonly ProviderType[],
  perEndpoint: readonly ProviderType[],
  endpointTokens: readonly Token[],
): void {
  const ownByEndpoint = new Set<Token>([
    ...endpointTokens,
    ...perEndpoint.map((item) => normalizeProvider(item).provide),
  ]);
  const sharedTokens = new Set(shared.map((item) => normalizeProvider(item).provide));
  for (const item of shared) {
    const rec = normalizeProvider(item);
    for (const token of injectedTokens(rec)) {
      if (sharedTokens.has(token) || !ownByEndpoint.has(token)) continue;
      throw new ServerProviderScopeTokenError(rec.metadata?.name ?? tokenName(rec.provide), tokenName(token));
    }
  }
}

/** Refuse `perEndpoint: true` on providers that aren't the server's: `owner` names where they are declared. */
export function refusePerEndpoint(list: readonly ProviderType[], owner: string): void {
  for (const item of list) {
    const rec = normalizeProvider(item);
    if (isPerEndpoint(rec)) throw new PerEndpointProviderError(rec.metadata?.name ?? tokenName(rec.provide), owner);
  }
}
