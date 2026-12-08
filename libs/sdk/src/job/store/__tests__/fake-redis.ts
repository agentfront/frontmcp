import { type RedisStateStoreLike } from '../redis-job-state.store';

/** The Redis commands the Redis job state store sends, kept in Maps. Its key patterns end in `*`. */
export function fakeRedis(): RedisStateStoreLike {
  const values = new Map<string, string>();
  const expiries = new Map<string, number>();
  function live(key: string): string | undefined {
    const expiry = expiries.get(key);
    if (expiry !== undefined && expiry <= Date.now()) {
      values.delete(key);
      expiries.delete(key);
    }
    return values.get(key);
  }
  const sets = new Map<string, Set<string>>();
  function setOf(key: string): Set<string> {
    let set = sets.get(key);
    if (!set) {
      set = new Set();
      sets.set(key, set);
    }
    return set;
  }
  return {
    get: async (key) => live(key) ?? null,
    set: async (key, value, ...args) => {
      if (args.includes('NX') && live(key) !== undefined) return null;
      const ex = args.indexOf('EX');
      if (ex >= 0) expiries.set(key, Date.now() + Number(args[ex + 1]) * 1000);
      else expiries.delete(key);
      values.set(key, value);
      return 'OK';
    },
    del: async (key) => (values.delete(String(key)) ? 1 : 0),
    expire: async (key, seconds) => {
      if (live(key) === undefined) return 0;
      expiries.set(key, Date.now() + seconds * 1000);
      return 1;
    },
    sadd: async (key, ...members) => {
      members.forEach((member) => setOf(key).add(member));
      return members.length;
    },
    srem: async (key, ...members) => members.filter((member) => setOf(key).delete(member)).length,
    smembers: async (key) => [...setOf(key)],
    // The one script the store runs: swap a lease list while it holds the expected value
    eval: async (_script, _keys, key, expected, next, ttlSeconds) => {
      if ((live(String(key)) ?? '') !== expected) return 0;
      values.set(String(key), String(next));
      expiries.set(String(key), Date.now() + Number(ttlSeconds) * 1000);
      return 1;
    },
    scan: async (_cursor, _match, pattern) => [
      '0',
      [...values.keys()].filter((key) => key.startsWith(String(pattern).replace(/\*$/, ''))),
    ],
  };
}
