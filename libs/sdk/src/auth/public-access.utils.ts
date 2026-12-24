import { isAnonymousSubject, publicAccessResourcesOf, type PublicAccessConfig } from '@frontmcp/auth';
import { type GuardManager, type PartitionKeyContext } from '@frontmcp/guard';
import { namespacedName } from '@frontmcp/utils';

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

/** Whether more than one app's entry of a kind has `name`, as its bare name or as its full name. */
export type IsSharedName = (name: string, as: 'name' | 'fullName') => boolean;

/**
 * Whether `publicAccess` lists an entry: by its URI, or by its app-qualified name or bare name, each only when
 * `isSharedName` says no other app's entry of that kind has it. A name more than one app has matches none of them.
 * Resources left out of `publicAccess` follow `tools` (`publicAccessResourcesOf`).
 */
export function isPubliclyListed(
  publicAccess: Partial<Pick<PublicAccessConfig, 'tools' | 'prompts' | 'resources'>>,
  kind: PublicAccessKind,
  entry: PublicAccessEntryNames,
  isSharedName: IsSharedName,
): boolean {
  const allowed = kind === 'resources' ? publicAccessResourcesOf(publicAccess) : (publicAccess[kind] ?? 'all');
  if (allowed === 'all') return true;
  const { fullName, uri } = entry;
  if (uri !== undefined && allowed.includes(uri)) return true;
  if (fullName !== undefined && allowed.includes(fullName) && !isSharedName(fullName, 'fullName')) return true;
  return allowed.includes(entry.name) && !isSharedName(entry.name, 'name');
}

/**
 * {@link isPubliclyListed} for the entries of `kind` in `scope`, counting each app's entries as they are on the first
 * check (hidden ones and remote apps' included, remote apps loaded first). A bare name in the namespace of a remote app
 * that did not load counts as shared. A shared name `publicAccess` lists is warned about once.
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

/** The tools this caller may be told of: for an anonymous one those `publicAccess` lists, for any other all of them. */
export async function publiclyListedTools<T>(
  scope: PublicAccessScope & Pick<ScopeEntry, 'auth'>,
  authInfo: unknown,
  tools: T[],
  entryOf: (tool: T) => PublicAccessEntryNames,
): Promise<T[]> {
  const publicAccess = publicAccessFor(scope.auth?.options, authInfo);
  if (!publicAccess) return tools;
  const isListed = await publicAccessMatcher(scope, publicAccess, 'tools');
  return tools.filter((tool) => isListed(entryOf(tool)));
}

/** One warning per name `publicAccess` lists that more than one app's entry of that kind has. */
export function warnSharedPublicAccessNames(
  scope: PublicAccessScope,
  publicAccess: PublicAccessConfig | undefined,
): void {
  for (const kind of ['tools', 'prompts', 'resources'] as const) {
    const allowed = publicAccess?.[kind];
    if (!Array.isArray(allowed)) continue;
    const isSharedName = sharedNameCheck(scope, kind);
    for (const name of allowed) if (!isSharedName(name, 'name')) isSharedName(name, 'fullName');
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

interface NameIndex {
  /** The registered entries with each name, as bare name or as full name, with their full names. */
  owners: Record<'name' | 'fullName', Map<string, Map<unknown, string | undefined>>>;
  /** The name prefixes of remote apps whose entries did not load (`undefined` when one has no namespace). */
  unloadedPrefixes: Array<string | undefined>;
}

function sharedNameCheck(scope: PublicAccessScope, kind: PublicAccessKind): IsSharedName {
  let index: NameIndex | undefined;
  return (name, as) => {
    index ??= indexNames(scope, kind);
    if (as === 'name' && index.unloadedPrefixes.some((prefix) => prefix === undefined || name.startsWith(prefix))) {
      return true;
    }
    const owners = index.owners[as].get(name);
    if (!owners || owners.size < 2) return false;
    warnSharedName(scope, kind, name, as, owners);
    return true;
  };
}

type EntryRegistries = Partial<Pick<ScopeEntry, 'tools' | 'prompts' | 'resources'>>;

function indexNames(scope: PublicAccessScope, kind: PublicAccessKind): NameIndex {
  const ofRegistry = (registry: EntryRegistries | undefined): PublicAccessEntryNames[] => {
    if (kind === 'tools') return registry?.tools?.getTools(true) ?? [];
    if (kind === 'prompts') return registry?.prompts?.getPrompts(true) ?? [];
    return [...(registry?.resources?.getResources(true) ?? []), ...(registry?.resources?.getResourceTemplates() ?? [])];
  };
  const remoteApps = (scope.providers?.getRegistries('AppRegistry') ?? [])
    .flatMap((registry) => registry.getApps())
    .filter((app) => app.isRemote);
  const index: NameIndex = { owners: { name: new Map(), fullName: new Map() }, unloadedPrefixes: [] };
  for (const entry of new Set([...ofRegistry(scope), ...remoteApps.flatMap((app) => ofRegistry(app))])) {
    // Each registered entry counts once, also when both the scope and its remote app hold it
    for (const as of ['name', 'fullName'] as const) {
      const key = entry[as];
      if (key === undefined) continue;
      const owners = index.owners[as].get(key) ?? new Map<unknown, string | undefined>();
      owners.set(entry, entry.fullName);
      index.owners[as].set(key, owners);
    }
  }
  for (const app of remoteApps) {
    if ((app as { getCapabilitiesLoaded?: () => boolean }).getCapabilitiesLoaded?.() !== false) continue;
    const { namespace, name } = app.metadata as { namespace?: string; name?: string };
    const prefix = namespace || name;
    index.unloadedPrefixes.push(prefix ? namespacedName(prefix, '') : undefined);
  }
  return index;
}

function warnSharedName(
  scope: PublicAccessScope,
  kind: PublicAccessKind,
  name: string,
  as: 'name' | 'fullName',
  owners: Map<unknown, string | undefined>,
): void {
  const warned = warnedSharedNames.get(scope) ?? new Set<string>();
  warnedSharedNames.set(scope, warned);
  if (warned.has(`${kind}:${name}`)) return;
  warned.add(`${kind}:${name}`);
  const fullNames = [...new Set(owners.values())].filter((fullName): fullName is string => !!fullName).sort();
  scope.logger.warn(
    as === 'fullName' || fullNames.length < 2
      ? `publicAccess.${kind} lists "${name}", which more than one app's entry has, and no full name tells them ` +
          'apart, so it matches none of them.'
      : `publicAccess.${kind} lists "${name}", which more than one app has, so it matches none of them. ` +
          `List the ones anonymous callers may use by their full names instead: ${fullNames.map((n) => `"${n}"`).join(', ')}.`,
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
