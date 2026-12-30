import { sha256Hex } from '@frontmcp/utils';

/** The `keyPrefix` of a `redis` option that sets none. */
const DEFAULT_KEY_PREFIX = 'mcp:';

/** The `keyPrefix` the host chose for a `redis` option; the default counts as none, also where it is written out. */
export function chosenKeyPrefix(keyPrefix: string | undefined): string | undefined {
  return keyPrefix === DEFAULT_KEY_PREFIX ? undefined : keyPrefix;
}

/** The part of a store key that names a server: a hash of its `info.name`. */
export function serverKeyPart(serverName: string): string {
  return sha256Hex(`server:${serverName}`).slice(0, 16);
}

/** The part that names this server in the keys of its stores under `future.storesPerServer`; undefined without it. */
export function ownStorePart(
  metadata: { info?: { name: string }; future?: { storesPerServer?: boolean } } | undefined,
): string | undefined {
  if (metadata?.future?.storesPerServer !== true || !metadata.info) return undefined;
  return serverKeyPart(metadata.info.name);
}

/**
 * What the keys of a server's sessions, of its instances' heartbeats and of their messages start with under
 * `future.storesPerServer`: the `redis.keyPrefix` it sets, or a prefix of its own in place of the default. The three go
 * together: an instance takes over the sessions it finds without a heartbeat of their owner.
 */
export function sessionKeysPrefix(keyPrefix: string | undefined, serverPart: string): string {
  return chosenKeyPrefix(keyPrefix) || `${DEFAULT_KEY_PREFIX}${serverPart}:`;
}
