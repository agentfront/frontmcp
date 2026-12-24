import { RedisSessionStore } from '../redis-session.store';
import type { StoredSession } from '../transport-session.types';
import { UpstashSessionStore } from '../upstash-session.store';

const mockTexts = new Map<string, string>();
const mockTtls = new Map<string, number | undefined>();
/** Runs after a read and before the write that follows it, as another instance's write can. */
let mockBetween: (() => void) | undefined;

jest.mock('@frontmcp/utils', () => {
  const store = (key: string, value: string, options?: { ttlSeconds?: number }) => {
    mockTexts.set(key, value);
    mockTtls.set(key, options?.ttlSeconds);
  };
  const adapter = jest.fn().mockImplementation(() => ({
    connect: async () => undefined,
    get: async (key: string) => mockTexts.get(key) ?? null,
    set: async (key: string, value: string, options?: { ttlSeconds?: number }) => store(key, value, options),
    setIfEquals: async (key: string, expected: string, value: string, options?: { ttlSeconds?: number }) => {
      mockBetween?.();
      if (mockTexts.get(key) !== expected) return false;
      store(key, value, options);
      return true;
    },
    delete: async (key: string) => mockTexts.delete(key),
    expire: async () => true,
    getClient: () => undefined,
  }));
  return {
    ...jest.requireActual('@frontmcp/utils'),
    UpstashStorageAdapter: adapter,
    RedisStorageAdapter: adapter,
  };
});

const storedSession = (overrides: Partial<StoredSession> = {}): StoredSession => ({
  session: { id: 's1', authorizationId: 'auth-1', protocol: 'streamable-http', createdAt: Date.now(), nodeId: 'n1' },
  authorizationId: 'auth-1',
  createdAt: Date.now(),
  lastAccessedAt: Date.now(),
  ...overrides,
});

const security = { enableSigning: true, signingSecret: 'test-signing-secret-with-enough-length' };

describe.each([
  ['RedisSessionStore', () => new RedisSessionStore({ host: '127.0.0.1' })],
  ['UpstashSessionStore', () => new UpstashSessionStore({ url: 'http://127.0.0.1', token: 't' })],
  ['RedisSessionStore with signing', () => new RedisSessionStore({ host: '127.0.0.1', security })],
  [
    'UpstashSessionStore with signing',
    () => new UpstashSessionStore({ url: 'http://127.0.0.1', token: 't', security }),
  ],
])('%s update', (_name, create) => {
  beforeEach(() => {
    mockTexts.clear();
    mockTtls.clear();
    mockBetween = undefined;
  });

  it('replaces a stored session with what the change makes of it, for the given time', async () => {
    const store = create();
    await store.set('s1', storedSession());

    await expect(store.update('s1', (session) => ({ ...session, skillSession: 'state' }), 90_000)).resolves.toBe(true);

    await expect(store.get('s1')).resolves.toMatchObject({ authorizationId: 'auth-1', skillSession: 'state' });
    expect(mockTtls.get('s1')).toBe(90);
  });

  it('without a time, keeps the session until its own expiry', async () => {
    const store = create();
    const session = storedSession();
    session.session.expiresAt = Date.now() + 60_000;
    await store.set('s1', session);
    mockTtls.clear();

    await store.update('s1', (stored) => stored);

    expect(mockTtls.get('s1')).toBe(60);
  });

  it('makes the change again on a session that another write changed first', async () => {
    const store = create();
    await store.set('s1', storedSession());
    await store.set('other', storedSession({ skillSession: 'written first' }));
    mockBetween = () => {
      mockTexts.set('s1', mockTexts.get('other') ?? '');
      mockBetween = undefined;
    };

    await store.update('s1', (session) => ({ ...session, initialized: true }));

    await expect(store.get('s1')).resolves.toMatchObject({ skillSession: 'written first', initialized: true });
  });

  it('does not store a session that is not stored, or that was deleted while it was changed', async () => {
    const store = create();
    await expect(store.update('s1', (session) => session)).resolves.toBe(false);

    await store.set('s1', storedSession());
    mockBetween = () => mockTexts.delete('s1');
    await expect(store.update('s1', (session) => session)).resolves.toBe(false);

    expect(mockTexts.has('s1')).toBe(false);
  });
});

it('gives up when other writes keep coming first', async () => {
  const store = new RedisSessionStore({ host: '127.0.0.1' });
  await store.set('s1', storedSession());
  let writes = 0;
  mockBetween = () => mockTexts.set('s1', JSON.stringify(storedSession({ createdAt: ++writes })));

  await expect(store.update('s1', (session) => session)).rejects.toThrow('was changed 100 times');
});
