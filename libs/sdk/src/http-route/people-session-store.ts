import type { PeopleAuthOptions, PeopleSignInStore } from '@frontmcp/auth';
import {
  createNamespacedStorage,
  createStorage,
  type SqliteAdapterOptions,
  type StorageAdapter,
  type StorageConfig,
} from '@frontmcp/utils';

import { isRedisConnectionOptions, redisOptionsSchema, redisStorageConfigOf, type FrontMcpLogger } from '../common';
import { serverKeyPart } from '../common/utils/server-keys.utils';
import {
  deserializeAndDecrypt,
  encryptAndSerialize,
  getElicitationSecret,
} from '../elicitation/store/elicitation-encryption';

const DEFAULT_KEY_PREFIX = 'mcp:';

export interface PeopleStoreSources {
  /** The server's `redis`. */
  redis?: unknown;
  /** The server's `sqlite`, with its path resolved. */
  sqlite?: SqliteAdapterOptions;
  /** The connected store of a Redis or SQLite `auth.tokenStorage`. */
  tokenStorage?: StorageAdapter;
}

export interface PeopleSessionStore {
  store: StorageAdapter;
  backend: 'redis' | 'sqlite' | 'auth.tokenStorage';
  close(): Promise<void>;
}

/** The server's Redis, with the `keyPrefix` its keys go under (`mcp:` by default). */
function serverRedis(redis: unknown): { config: StorageConfig; keyPrefix: string } | undefined {
  const parsed = redis === undefined ? undefined : redisOptionsSchema.safeParse(redis);
  if (!parsed?.success || !isRedisConnectionOptions(parsed.data)) return undefined;
  return { config: redisStorageConfigOf(parsed.data), keyPrefix: parsed.data.keyPrefix || DEFAULT_KEY_PREFIX };
}

/** Where people sessions are kept: the server's `redis`, else its `sqlite`, else `auth.tokenStorage`; none with `store: false`. */
export function peopleStoreBackend(
  options: Pick<PeopleAuthOptions, 'store'>,
  sources: PeopleStoreSources,
): PeopleSessionStore['backend'] | undefined {
  if (options.store === false) return undefined;
  if (serverRedis(sources.redis)) return 'redis';
  if (sources.sqlite) return 'sqlite';
  return sources.tokenStorage ? 'auth.tokenStorage' : undefined;
}

/**
 * Open the store people sessions are kept in, under `<redis.keyPrefix>people:<server name>:` on the server's Redis and
 * `mcp:people:<server name>:` on the other stores, so two servers sharing a store never share a sign-in, whether their
 * names or their `keyPrefix`es tell them apart. A store that cannot be opened is logged and leaves the sessions in
 * memory, as before.
 */
export async function openPeopleSessionStore(
  options: Pick<PeopleAuthOptions, 'store'>,
  sources: PeopleStoreSources,
  serverName: string,
  logger: FrontMcpLogger,
): Promise<PeopleSessionStore | undefined> {
  const backend = peopleStoreBackend(options, sources);
  const redis = backend === 'redis' ? serverRedis(sources.redis) : undefined;
  const prefix = `${redis?.keyPrefix ?? DEFAULT_KEY_PREFIX}people:${serverName}:`;
  if (backend === undefined) {
    if (options.store !== false) {
      logger.warn(
        'http.auth.people keeps sign-in sessions in memory, so a restart signs everyone out: give the server a redis ' +
          "or sqlite store to keep them, or set http.auth.people to { mode: 'loopback-token', store: false } to keep " +
          'them in memory without this warning',
      );
    }
    return undefined;
  }
  if (backend === 'auth.tokenStorage' && sources.tokenStorage) {
    return { store: createNamespacedStorage(sources.tokenStorage, prefix), backend, close: async () => undefined };
  }
  const config = redis ? redis.config : { type: 'sqlite' as const, sqlite: sources.sqlite };
  try {
    const storage = await createStorage({ ...config, prefix, fallback: 'error' });
    return { store: storage, backend, close: () => storage.disconnect() };
  } catch (error) {
    logger.warn(
      `http.auth.people: the ${backend} store cannot be opened, so sign-in sessions stay in memory and a restart ` +
        `signs everyone out: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Encrypts each value for its key, so one that was written, changed or moved without the secret is not there. */
function encrypted(storage: StorageAdapter, prefix: string, secret: string): PeopleSignInStore {
  return {
    get: async (key) => {
      const raw = await storage.get(key);
      return raw === null ? null : deserializeAndDecrypt<string>(raw, prefix + key, secret);
    },
    set: async (key, value, options) =>
      storage.set(key, await encryptAndSerialize(value, prefix + key, secret), options),
    delete: (key) => storage.delete(key),
  };
}

/**
 * Open the store of the persistent questions, a Cloudflare one, for the codes and sessions of the people who answer
 * them: every isolate of the Worker reads it. Encrypted with the secret of the questions, if there is one.
 */
export async function openPeopleSignInStore(
  storage: StorageConfig,
  serverName: string,
): Promise<{ store: PeopleSignInStore; close(): Promise<void> }> {
  const prefix = `${DEFAULT_KEY_PREFIX}people:${serverKeyPart(serverName)}:`;
  const opened = await createStorage({ ...storage, prefix, fallback: 'error' });
  const secret = getElicitationSecret();
  return { store: secret ? encrypted(opened, prefix, secret) : opened, close: () => opened.disconnect() };
}
