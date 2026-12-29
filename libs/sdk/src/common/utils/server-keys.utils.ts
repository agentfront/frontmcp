import { sha256Hex } from '@frontmcp/utils';

/** The `keyPrefix` of a `redis` option that sets none. */
const DEFAULT_KEY_PREFIX = 'mcp:';

/** The part of a store key that names a server: a hash of its `info.name`. */
export function serverKeyPart(serverName: string): string {
  return sha256Hex(`server:${serverName}`).slice(0, 16);
}

/** The `keyPrefix` the host chose for a `redis` option; the default counts as none, also where it is written out. */
export function chosenKeyPrefix(keyPrefix: string | undefined): string | undefined {
  return keyPrefix === DEFAULT_KEY_PREFIX ? undefined : keyPrefix;
}

/**
 * What the keys of a server's sessions, of its instances' heartbeats and of their messages start with on Redis: the
 * `redis.keyPrefix` it sets, or a prefix of its own in place of the default. The three go together: an instance takes
 * over the sessions it finds without a heartbeat of their owner.
 */
export function sessionKeysPrefix(keyPrefix: string | undefined, serverName: string): string {
  return chosenKeyPrefix(keyPrefix) || `${DEFAULT_KEY_PREFIX}${serverKeyPart(serverName)}:`;
}
