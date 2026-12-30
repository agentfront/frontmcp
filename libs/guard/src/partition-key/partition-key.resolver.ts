/**
 * Partition Key Resolver
 *
 * Resolves a partition key string from a PartitionKey config and context.
 */

import { clientAddressKey } from '@frontmcp/utils';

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

  const ctx: PartitionKeyContext = context ?? { sessionId: 'anonymous' };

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
      if (ctx.clientIp !== undefined) return clientAddressKey(ctx.clientIp);
      return ctx.userId ? userPartition(ctx) : UNRESOLVED_IP_PARTITION;
    case 'session':
      return ctx.sessionId;
    case 'userId':
      if (ctx.userId === undefined) return ctx.sessionId;
      // A user id is its partition as before; one in a tenant is marked (a user id of that form shares its bucket)
      if (ctx.tenant !== undefined) return `${TENANT_USER_MARK}${JSON.stringify([ctx.tenant, ctx.userId])}`;
      return ctx.userId;
    case 'tenant':
      return ctx.tenant === undefined ? UNRESOLVED_TENANT_PARTITION : `tenant:${ctx.tenant}`;
    default:
      return 'global';
  }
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
