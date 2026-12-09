import { isAnonymousSubject, publicAccessResourcesOf, type PublicAccessConfig } from '@frontmcp/auth';
import { type GuardManager, type PartitionKeyContext } from '@frontmcp/guard';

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

/**
 * Whether `publicAccess` lists an entry, by any of its names: its name or its app-qualified name, and for a resource
 * its URI (a template's URI template). Resources left out of `publicAccess` follow `tools` (`publicAccessResourcesOf`).
 */
export function isPubliclyListed(
  publicAccess: Partial<Pick<PublicAccessConfig, 'tools' | 'prompts' | 'resources'>>,
  kind: 'tools' | 'prompts' | 'resources',
  names: Array<string | undefined>,
): boolean {
  const allowed = kind === 'resources' ? publicAccessResourcesOf(publicAccess) : (publicAccess[kind] ?? 'all');
  return allowed === 'all' || names.some((name) => name !== undefined && allowed.includes(name));
}

/** The names `publicAccess.resources` may list a resource or template by: its full name, name, and URI or URI template. */
export function publicResourceNames(resource: {
  fullName?: string;
  name: string;
  uri?: string;
  uriTemplate?: string;
  isTemplate?: boolean;
}): Array<string | undefined> {
  return [resource.fullName, resource.name, resource.isTemplate ? resource.uriTemplate : resource.uri];
}

const LIST_OF_KIND = { tool: 'tools', prompt: 'prompts', resource: 'resources' } as const;

/**
 * Refuses an anonymous caller an entry `publicAccess` does not list, and counts the call against
 * `publicAccess.rateLimit` (per IP, per minute) when the server has a guard manager. `count: false` checks the list
 * only (a subscription, and the check each update of it repeats).
 */
export async function enforcePublicAccess(
  publicAccess: PublicAccessConfig,
  entry: { kind: 'tool' | 'prompt' | 'resource'; names: Array<string | undefined>; label?: string },
  guard: GuardManager | undefined,
  partition: PartitionKeyContext | undefined,
  options: { count?: boolean } = {},
): Promise<void> {
  if (!isPubliclyListed(publicAccess, LIST_OF_KIND[entry.kind], entry.names)) {
    throw new PublicAccessDeniedError(entry.kind, entry.label ?? entry.names.find((name) => name !== undefined) ?? '');
  }
  if (options.count === false) return;
  await countPublicAccessCall(publicAccess, guard, partition);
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
