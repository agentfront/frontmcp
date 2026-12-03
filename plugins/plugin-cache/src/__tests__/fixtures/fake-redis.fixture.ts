import { RELEASE_LOCK_SCRIPT } from '../../providers/cache-lock.script';

/**
 * One Redis database in memory, for several server instances to share: the GET, MGET, SET (`NX` included, without
 * expiry), DEL and EXISTS the cache uses, and the script that releases a lock, run as Redis would run it.
 */
export function createFakeRedis() {
  const strings = new Map<string, string>();
  return {
    strings,
    get: jest.fn(async (key: string) => strings.get(key) ?? null),
    mget: jest.fn(async (...keys: string[]) => keys.map((key) => strings.get(key) ?? null)),
    set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && strings.has(key)) return null;
      strings.set(key, value);
      return 'OK';
    }),
    del: jest.fn(async (key: string) => (strings.delete(key) ? 1 : 0)),
    exists: jest.fn(async (key: string) => (strings.has(key) ? 1 : 0)),
    eval: jest.fn(async (script: string, _numKeys: number, key: string, token: string) => {
      const releases = script === RELEASE_LOCK_SCRIPT && strings.get(key) === token;
      return releases && strings.delete(key) ? 1 : 0;
    }),
  };
}
