import { ProviderScope, tokenName, type Token } from '@frontmcp/di';

import type { ProviderMetadata, ProviderRecord, ProviderType } from '../common';
import { ContainerProviderScopeError } from '../errors';
import type { ContainerHandle } from './container-handle';
import { normalizeProvider } from './provider.utils';

/** Marks the metadata of a provider whose instance a container built. */
const BORROWED = Symbol('borrowed');

interface BorrowedMetadata extends ProviderMetadata {
  readonly [BORROWED]?: true;
}

export function isBorrowed(provider: ProviderRecord): boolean {
  return (provider.metadata as BorrowedMetadata | undefined)?.[BORROWED] === true;
}

/** Where a borrowed instance goes in a provider list, before the instances are put in the container's build order. */
const BORROWED_SLOT = Symbol('borrowed-slot');

/**
 * `list`, with each provider whose token the container built replaced by the container's instance; with `addOthers`,
 * the container's other instances are added after them, so a server sees every provider of its container. The borrowed
 * instances take their places in the container's build order, so each is readied after those it depends on. A
 * provider `list` declares per request (CONTEXT-scoped) whose token the container built as one instance is refused.
 */
export function borrowProviders(
  list: readonly ProviderType[],
  built: ReadonlyMap<Token, unknown> | undefined,
  addOthers: boolean,
): ProviderType[] {
  if (!built || built.size === 0) return [...list];
  const borrowedNames = new Map<Token, string>();
  const slotTokens: Token[] = [];
  const providers: Array<ProviderType | typeof BORROWED_SLOT> = list.map((item) => {
    const { provide, metadata } = normalizeProvider(item);
    if (!built.has(provide)) return item;
    const scope = metadata?.scope ?? ProviderScope.GLOBAL;
    if (scope !== ProviderScope.GLOBAL) throw new ContainerProviderScopeError(tokenName(provide), scope);
    borrowedNames.set(provide, metadata?.name ?? tokenName(provide));
    slotTokens.push(provide);
    return BORROWED_SLOT;
  });
  if (addOthers) {
    for (const token of built.keys()) {
      if (borrowedNames.has(token)) continue;
      borrowedNames.set(token, tokenName(token));
      slotTokens.push(token);
      providers.push(BORROWED_SLOT);
    }
  }
  const buildIndex = new Map([...built.keys()].map((token, index) => [token, index]));
  slotTokens.sort((first, second) => (buildIndex.get(first) ?? 0) - (buildIndex.get(second) ?? 0));
  let nextSlot = 0;
  return providers.map((item) => {
    if (item !== BORROWED_SLOT) return item;
    const token = slotTokens[nextSlot++];
    const name = borrowedNames.get(token) ?? tokenName(token);
    return {
      name,
      provide: token,
      scope: ProviderScope.GLOBAL,
      useValue: built.get(token),
      metadata: { [BORROWED]: true },
    };
  });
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
