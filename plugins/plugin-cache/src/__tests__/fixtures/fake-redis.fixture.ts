/** One Redis database in memory, for several server instances to share: the GET, MGET, SET and DEL the cache uses. */
export function createFakeRedis() {
  const strings = new Map<string, string>();
  return {
    strings,
    get: jest.fn(async (key: string) => strings.get(key) ?? null),
    mget: jest.fn(async (...keys: string[]) => keys.map((key) => strings.get(key) ?? null)),
    set: jest.fn(async (key: string, value: string) => {
      strings.set(key, value);
      return 'OK';
    }),
    del: jest.fn(async (key: string) => (strings.delete(key) ? 1 : 0)),
  };
}
