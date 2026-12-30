import { isAnonymousSubject, type PublicAccessConfig } from '@frontmcp/auth';
import { type PartitionKeyContext } from '@frontmcp/guard';

import { loadRemoteAppCapabilities } from '../app/remote-capabilities.utils';
import type { ResourceEntry, ScopeEntry } from '../common';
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

/** The names `publicAccess` may list an entry by: its app-qualified name, its bare name, and a resource's URI. */
export interface PublicAccessEntryNames {
  fullName?: string;
  name: string;
  /** The URI of a resource, or the URI template of a template */
  uri?: string;
}

export function publicResourceNames({ fullName, name, uri, uriTemplate }: ResourceEntry): PublicAccessEntryNames {
  return { fullName, name, uri: uri ?? uriTemplate };
}

/** Where `publicAccess` reads the entries of a kind from: the scope's registries, and its remote apps. */
export type PublicAccessScope = Pick<ScopeEntry, 'logger'> &
  Partial<Pick<ScopeEntry, 'tools' | 'prompts' | 'resources' | 'providers'>>;

/** Whether more than one app's entry of a kind has `name`, as its bare name or as its full name. */
export type IsSharedName = (name: string, as: 'name' | 'fullName') => boolean;

/**
 * Whether `publicAccess` lists an entry: by its app-qualified name or by its bare name, each only when `isSharedName`
 * says no other app's entry of that kind has it. A name more than one app has matches none of them.
 */
export function isPubliclyListed(
  publicAccess: PublicAccessConfig,
  kind: PublicAccessKind,
  entry: PublicAccessEntryNames,
  isSharedName: IsSharedName,
): boolean {
  const allowed = publicAccess[kind] ?? 'all';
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
  publicAccess: PublicAccessConfig,
  kind: PublicAccessKind,
): Promise<(entry: PublicAccessEntryNames) => boolean> {
  if (Array.isArray(publicAccess[kind])) await loadRemoteAppCapabilities(scope);
  const isSharedName = sharedNameCheck(scope, kind);
  return (entry) => isPubliclyListed(publicAccess, kind, entry, isSharedName);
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

function indexNames(scope: PublicAccessScope, kind: PublicAccessKind): NameIndex {
  type Registries = Partial<Pick<ScopeEntry, 'tools' | 'prompts' | 'resources'>>;
  const ofRegistry = (registry: Registries | undefined): PublicAccessEntryNames[] => {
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
    index.unloadedPrefixes.push(prefix ? `${prefix}:` : undefined);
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

/**
 * Refuses an anonymous caller an entry `publicAccess` does not list, and counts the call against
 * `publicAccess.rateLimit` (per IP, per minute) when the server has a guard manager.
 */
export async function enforcePublicAccess(
  publicAccess: PublicAccessConfig,
  entry: { kind: 'tool' | 'prompt' | 'resource'; label?: string } & PublicAccessEntryNames,
  scope: PublicAccessScope & Pick<ScopeEntry, 'publicAccessGuard'>,
  partition: PartitionKeyContext | undefined,
): Promise<void> {
  if (!(await publicAccessMatcher(scope, publicAccess, `${entry.kind}s`))(entry)) {
    throw new PublicAccessDeniedError(entry.kind, entry.label ?? (entry.fullName || entry.name));
  }
  const guard = scope.publicAccessGuard;
  if (!guard || !publicAccess.rateLimit) return;
  const result = await guard.checkRateLimit(
    PUBLIC_ACCESS_RATE_LIMIT_KEY,
    { maxRequests: publicAccess.rateLimit, windowMs: PUBLIC_ACCESS_WINDOW_MS, partitionBy: 'ip' },
    partition,
  );
  if (!result.allowed) throw new RateLimitError(Math.ceil((result.retryAfterMs ?? PUBLIC_ACCESS_WINDOW_MS) / 1000));
}
