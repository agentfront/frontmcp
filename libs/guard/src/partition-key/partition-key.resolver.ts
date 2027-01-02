/**
 * Partition Key Resolver
 *
 * Resolves a partition key string from a PartitionKey config and context.
 */

import type { PartitionKey, PartitionKeyContext } from './types';

/**
 * Bucket for callers whose IP cannot be established.
 *
 * Deliberately not a value that could equal a real IP, so it cannot collide with one.
 */
const UNRESOLVED_IP_PARTITION = 'ip:unresolved';

/**
 * Bucket for callers without a tenant under `partitionBy: 'tenant'`: one shared budget, outside the `tenant:` keys of
 * named tenants, so no tenant's name reaches it.
 */
const UNRESOLVED_TENANT_PARTITION = 'no-tenant';

/** Bucket for callers without a workload grant entry under `partitionBy: 'grantEntry'`. */
const UNRESOLVED_GRANT_ENTRY_PARTITION = 'no-grant-entry';

/** The session id of a caller without a user and a session, and the bucket of such callers without an address. */
export const ANONYMOUS_PARTITION = 'anonymous';

/** What the user partition of a caller with a tenant starts with. */
const TENANT_USER_MARK = '~';

/**
 * Resolve a partition key string from the given strategy and context.
 */
export function resolvePartitionKey(
  partitionBy: PartitionKey | undefined,
  context: PartitionKeyContext | undefined,
): string {
  if (!partitionBy || partitionBy === 'global') {
    return 'global';
  }

  const ctx: PartitionKeyContext = context ?? { sessionId: ANONYMOUS_PARTITION };

  if (typeof partitionBy === 'function') {
    return partitionBy(ctx);
  }

  switch (partitionBy) {
    case 'ip':
      // The socket peer, where one exists (GHSA-p3qf-fcwm-35x4). Then the authenticated
      // user, which the server establishes. Never the session id: a caller sets
      // `mcp-session-id` itself and a request without one is given a fresh UUID, so keying
      // on it would let a caller mint a new budget per request and never be limited.
      //
      // With no identity of either kind the remaining callers share one bounded bucket. That
      // is a deliberate trade: a shared budget still caps total load, where a per-request key
      // caps nothing. It only applies where no peer address exists at all — the web-fetch
      // adapter supplies one on Cloudflare Workers, Deno and Bun, and behind a proxy
      // FRONTMCP_TRUST_PROXY makes the forwarded client IP available.
      return ctx.clientIp ?? (ctx.userId ? userPartition(ctx) : UNRESOLVED_IP_PARTITION);
    case 'session':
      return ctx.sessionId === ANONYMOUS_PARTITION ? anonymousPartition(ctx) : ctx.sessionId;
    case 'userId':
      // Never the id of the session: a caller without a user opens as many as it likes
      if (ctx.userId === undefined) return anonymousPartition(ctx);
      // A user id is its partition as before; one in a tenant is marked (a user id of that form shares its bucket)
      if (ctx.tenant !== undefined) return `${TENANT_USER_MARK}${JSON.stringify([ctx.tenant, ctx.userId])}`;
      return ctx.userId;
    case 'caller':
      // A signed-in user keeps one budget whatever address it calls from, and callers behind one NAT keep theirs
      return ctx.userId === undefined ? (ctx.clientIp ?? UNRESOLVED_IP_PARTITION) : userPartition(ctx);
    case 'tenant':
      return ctx.tenant === undefined ? UNRESOLVED_TENANT_PARTITION : `tenant:${ctx.tenant}`;
    case 'grantEntry':
      return ctx.grantEntry === undefined ? UNRESOLVED_GRANT_ENTRY_PARTITION : `grant-entry:${ctx.grantEntry}`;
    default:
      return 'global';
  }
}

/** The bucket of a caller without a user: its address, marked, so no user id or session id shares it. */
function anonymousPartition({ clientIp }: PartitionKeyContext): string {
  return clientIp === undefined ? ANONYMOUS_PARTITION : `~ip:${clientIp}`;
}

/** The bucket of a signed-in user. One in a tenant is marked, so no user id without one, whatever its form, shares it. */
function userPartition({ tenant, userId }: PartitionKeyContext): string {
  return tenant === undefined ? `user:${userId}` : `${TENANT_USER_MARK}user:${JSON.stringify([tenant, userId])}`;
}

/**
 * Build a full storage key combining entity name, partition key, and optional suffix.
 */
export function buildStorageKey(entityName: string, partitionKey: string, suffix?: string): string {
  const parts = [entityName, partitionKey];
  if (suffix) {
    parts.push(suffix);
  }
  return parts.join(':');
}
