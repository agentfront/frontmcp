import { ProviderScope, tokenName, type Token } from '@frontmcp/di';

import type { ProviderType } from '../common';
import { ContainerProviderScopeError } from '../errors';
import type { ContainerHandle } from './container-handle';
import { normalizeProvider } from './provider.utils';

/**
 * `list`, with each provider whose token the container built replaced by the container's instance; with `addOthers`,
 * the container's other instances are added after them, so a server sees every provider of its container. A provider
 * `list` declares per request (CONTEXT-scoped) whose token the container built as one instance is refused.
 */
export function borrowProviders(
  list: readonly ProviderType[],
  built: ReadonlyMap<Token, unknown> | undefined,
  addOthers: boolean,
): ProviderType[] {
  if (!built || built.size === 0) return [...list];
  const borrowed = (token: Token, name: string): ProviderType => ({
    name,
    provide: token,
    scope: ProviderScope.GLOBAL,
    useValue: built.get(token),
  });
  const listed = new Set<Token>();
  const providers = list.map((item) => {
    const { provide, metadata } = normalizeProvider(item);
    listed.add(provide);
    if (!built.has(provide)) return item;
    const scope = metadata?.scope ?? ProviderScope.GLOBAL;
    if (scope !== ProviderScope.GLOBAL) throw new ContainerProviderScopeError(tokenName(provide), scope);
    return borrowed(provide, metadata?.name ?? tokenName(provide));
  });
  if (!addOthers) return providers;
  for (const token of built.keys()) {
    if (!listed.has(token)) providers.push(borrowed(token, tokenName(token)));
  }
  return providers;
}

/**
 * A server's `providers` on `container`: `list` with the container's instances borrowed, then its other server-level
 * ones, the instances it built and, as declared, those it did not (CONTEXT-scoped), which each request builds.
 */
export function serverProvidersOn(
  list: readonly ProviderType[],
  container: ContainerHandle | undefined,
): ProviderType[] {
  const providers = borrowProviders(list, container?.server, true);
  if (!container) return providers;
  const listed = new Set(providers.map((item) => normalizeProvider(item).provide));
  for (const item of container.serverDeclared) {
    if (!listed.has(normalizeProvider(item).provide)) providers.push(item);
  }
  return providers;
}
