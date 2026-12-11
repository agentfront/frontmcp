import { isAnonymousSubject, publicAccessResourcesOf, type PublicAccessConfig } from '@frontmcp/auth';
import { type GuardManager, type PartitionKeyContext } from '@frontmcp/guard';

import { loadRemoteAppCapabilities } from '../app/remote-capabilities.utils';
import type { ScopeEntry } from '../common';
import { PublicAccessDeniedError, RateLimitError } from '../errors';

const PUBLIC_ACCESS_RATE_LIMIT_KEY = '__public_access__';
const PUBLIC_ACCESS_WINDOW_MS = 60_000;

/** The `publicAccess` of the auth options, for an anonymous caller; undefined when it does not restrict this caller. */
export function publicAccessFor(authOptions: unknown, authInfo: unknown): PublicAccessConfig | undefined {
  const publicAccess = (authOptions as { publicAccess?: PublicAccessConfig } | undefined)?.publicAccess;
  if (!publicAccess) return undefined;
  const info = authInfo as { user?: { sub?: unknown }; extra?: { user?: { sub?: unknown } } } | undefined;
  return isAnonymousSubject(info?.user?.sub ?? info?.extra?.user?.sub) ? publicAccess : undefined;
}

type PublicAccessKind = 'tools' | 'prompts' | 'resources';

/**
 * The names `publicAccess` may list an entry by: its app-qualified name, its bare name, and for a resource its URI (a
 * template's URI template).
 */
export interface PublicAccessEntryNames {
  fullName?: string;
  name: string;
  uri?: string;
}

/** Where `publicAccess` reads the entries of a kind from: the scope's registries, and its remote apps. */
export type PublicAccessScope = Pick<ScopeEntry, 'logger'> &
  Partial<Pick<ScopeEntry, 'tools' | 'prompts' | 'resources' | 'providers'>>;

/**
 * Whether `publicAccess` lists an entry: by its app-qualified name or URI, or by its bare name when `isSharedName` says
 * no other app's entry of that kind has that name. A bare name more than one app has matches none of them. Resources
 * left out of `publicAccess` follow `tools` (`publicAccessResourcesOf`).
 */
export function isPubliclyListed(
  publicAccess: Partial<Pick<PublicAccessConfig, 'tools' | 'prompts' | 'resources'>>,
  kind: PublicAccessKind,
  entry: PublicAccessEntryNames,
  isSharedName: (name: string) => boolean,
): boolean {
  const allowed = kind === 'resources' ? publicAccessResourcesOf(publicAccess) : (publicAccess[kind] ?? 'all');
  if (allowed === 'all') return true;
  if ([entry.fullName, entry.uri].some((name) => name !== undefined && allowed.includes(name))) return true;
  return allowed.includes(entry.name) && !isSharedName(entry.name);
}

/**
 * {@link isPubliclyListed} for the entries of `kind` in `scope`, counting the scope's entries as they are on the first
 * bare-name check (hidden ones and remote apps' included, remote apps loaded first). A shared bare name `publicAccess`
 * lists is warned about once.
 */
export async function publicAccessMatcher(
  scope: PublicAccessScope,
  publicAccess: Partial<Pick<PublicAccessConfig, 'tools' | 'prompts' | 'resources'>>,
  kind: PublicAccessKind,
): Promise<(entry: PublicAccessEntryNames) => boolean> {
  const allowed = kind === 'resources' ? publicAccessResourcesOf(publicAccess) : publicAccess[kind];
  if (Array.isArray(allowed)) await loadRemoteAppCapabilities(scope);
  const isSharedName = sharedNameCheck(scope, kind);
  return (entry) => isPubliclyListed(publicAccess, kind, entry, isSharedName);
}

/** One warning per bare name `publicAccess` lists that more than one app's entry of that kind has. */
export function warnSharedPublicAccessNames(
  scope: PublicAccessScope,
  publicAccess: PublicAccessConfig | undefined,
): void {
  for (const kind of ['tools', 'prompts', 'resources'] as const) {
    const allowed = publicAccess?.[kind];
    if (!Array.isArray(allowed)) continue;
    const isSharedName = sharedNameCheck(scope, kind);
    for (const name of allowed) isSharedName(name);
  }
}

/** The names `publicAccess.resources` may list a resource or template by. */
export function publicResourceEntry(resource: {
  fullName?: string;
  name: string;
  uri?: string;
  uriTemplate?: string;
  isTemplate?: boolean;
}): PublicAccessEntryNames {
  return {
    fullName: resource.fullName,
    name: resource.name,
    uri: resource.isTemplate ? resource.uriTemplate : resource.uri,
  };
}

const warnedSharedNames = new WeakMap<object, Set<string>>();

function sharedNameCheck(scope: PublicAccessScope, kind: PublicAccessKind): (name: string) => boolean {
  let fullNamesByName: Map<string, Set<unknown>> | undefined;
  return (name) => {
    fullNamesByName ??= fullNamesByBareName(entriesOf(scope, kind));
    const fullNames = fullNamesByName.get(name);
    if (!fullNames || fullNames.size < 2) return false;
    warnSharedName(scope, kind, name, fullNames);
    return true;
  };
}

type EntryRegistries = Partial<Pick<ScopeEntry, 'tools' | 'prompts' | 'resources'>>;

function entriesOf(scope: PublicAccessScope, kind: PublicAccessKind): PublicAccessEntryNames[] {
  const ofRegistry = (registry: EntryRegistries | undefined): PublicAccessEntryNames[] => {
    if (kind === 'tools') return registry?.tools?.getTools(true) ?? [];
    if (kind === 'prompts') return registry?.prompts?.getPrompts(true) ?? [];
    return [...(registry?.resources?.getResources(true) ?? []), ...(registry?.resources?.getResourceTemplates() ?? [])];
  };
  const remoteApps = (scope.providers?.getRegistries('AppRegistry') ?? [])
    .flatMap((registry) => registry.getApps())
    .filter((app) => app.isRemote);
  return [...ofRegistry(scope), ...remoteApps.flatMap((app) => ofRegistry(app))];
}

function fullNamesByBareName(entries: PublicAccessEntryNames[]): Map<string, Set<unknown>> {
  const byName = new Map<string, Set<unknown>>();
  for (const entry of entries) {
    const fullNames = byName.get(entry.name) ?? new Set<unknown>();
    fullNames.add(entry.fullName ?? entry);
    byName.set(entry.name, fullNames);
  }
  return byName;
}

function warnSharedName(scope: PublicAccessScope, kind: PublicAccessKind, name: string, fullNames: Set<unknown>): void {
  const warned = warnedSharedNames.get(scope) ?? new Set<string>();
  warnedSharedNames.set(scope, warned);
  if (warned.has(`${kind}:${name}`)) return;
  warned.add(`${kind}:${name}`);
  const qualified = [...fullNames].filter((fullName): fullName is string => typeof fullName === 'string').sort();
  scope.logger.warn(
    `publicAccess.${kind} lists "${name}", which more than one app has, so it matches none of them. ` +
      `List the ones anonymous callers may use by their full names instead: ${qualified.map((n) => `"${n}"`).join(', ')}.`,
  );
}

const LIST_OF_KIND = { tool: 'tools', prompt: 'prompts', resource: 'resources' } as const;

/**
 * Refuses an anonymous caller an entry `publicAccess` does not list, and counts the call against
 * `publicAccess.rateLimit` (per IP, per minute) when the server has a guard manager. `count: false` checks the list
 * only (a subscription, and the check each update of it repeats).
 */
export async function enforcePublicAccess(
  publicAccess: PublicAccessConfig,
  entry: { kind: 'tool' | 'prompt' | 'resource'; label?: string } & PublicAccessEntryNames,
  scope: PublicAccessScope & Pick<ScopeEntry, 'publicAccessGuard'>,
  partition: PartitionKeyContext | undefined,
  options: { count?: boolean } = {},
): Promise<void> {
  if (!(await publicAccessMatcher(scope, publicAccess, LIST_OF_KIND[entry.kind]))(entry)) {
    throw new PublicAccessDeniedError(entry.kind, entry.label ?? (entry.fullName || entry.name));
  }
  if (options.count === false) return;
  await countPublicAccessCall(publicAccess, scope.publicAccessGuard, partition);
}

/** Counts an anonymous caller's call against `publicAccess.rateLimit` (per IP, per minute), when the server has a guard manager. */
export async function countPublicAccessCall(
  publicAccess: PublicAccessConfig,
  guard: GuardManager | undefined,
  partition: PartitionKeyContext | undefined,
): Promise<void> {
  if (!guard || !publicAccess.rateLimit) return;
  const result = await guard.checkRateLimit(
    PUBLIC_ACCESS_RATE_LIMIT_KEY,
    { maxRequests: publicAccess.rateLimit, windowMs: PUBLIC_ACCESS_WINDOW_MS, partitionBy: 'ip' },
    partition,
  );
  if (!result.allowed) throw new RateLimitError(Math.ceil((result.retryAfterMs ?? PUBLIC_ACCESS_WINDOW_MS) / 1000));
}
