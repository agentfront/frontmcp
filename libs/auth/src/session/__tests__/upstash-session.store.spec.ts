import { SessionSecretRequiredError } from '../../errors';
import type { StoredSession } from '../transport-session.types';
import { UpstashSessionStore } from '../upstash-session.store';

const mockStoredValues = new Map<string, string>();

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  UpstashStorageAdapter: jest.fn().mockImplementation(() => ({
    connect: jest.fn(async () => undefined),
    get: jest.fn(async (key: string) => mockStoredValues.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      mockStoredValues.set(key, value);
    }),
    delete: jest.fn(async (key: string) => mockStoredValues.delete(key)),
    expire: jest.fn(async () => true),
  })),
}));

function createStoredSession(): StoredSession {
  const now = Date.now();
  return {
    session: {
      id: 'session-1',
      authorizationId: 'auth-1',
      protocol: 'streamable-http',
      createdAt: now,
      expiresAt: now + 3600000,
      nodeId: 'node-1',
    },
    authorizationId: 'auth-1',
    createdAt: now,
    lastAccessedAt: now,
  };
}

describe('UpstashSessionStore', () => {
  const connection = { url: 'https://kv.example.com', token: 'token' };

  beforeEach(() => {
    mockStoredValues.clear();
  });

  it('reads back a session stored as a JSON string', async () => {
    const store = new UpstashSessionStore(connection);
    const storedSession = createStoredSession();

    await store.set('session-1', storedSession);

    await expect(store.get('session-1')).resolves.toMatchObject({
      ...storedSession,
      lastAccessedAt: expect.any(Number),
    });
  });

  it('reads back a signed session', async () => {
    const store = new UpstashSessionStore({
      ...connection,
      security: { enableSigning: true, signingSecret: 'test-signing-secret-with-enough-length' },
    });
    const storedSession = createStoredSession();

    await store.set('session-1', storedSession);

    await expect(store.get('session-1')).resolves.toMatchObject({ authorizationId: 'auth-1' });
  });

  it.each([
    [120_000, null],
    [1_000, 'kept'],
  ])(
    'applies security.maxLifetimeMs to a session created %pms ago that has no maxLifetimeAt',
    async (ageMs, expected) => {
      const store = new UpstashSessionStore({ ...connection, security: { maxLifetimeMs: 60_000 } });
      mockStoredValues.set('session-1', JSON.stringify({ ...createStoredSession(), createdAt: Date.now() - ageMs }));

      const result = await store.get('session-1');

      expect(result === null ? null : 'kept').toBe(expected);
      expect(mockStoredValues.has('session-1')).toBe(expected !== null);
    },
  );

  it('refuses to build a store with signing enabled and no signing secret, outside production too', () => {
    const saved = process.env['MCP_SESSION_SECRET'];
    delete process.env['MCP_SESSION_SECRET'];
    try {
      expect(() => new UpstashSessionStore({ ...connection, security: { enableSigning: true } })).toThrow(
        SessionSecretRequiredError,
      );
    } finally {
      if (saved !== undefined) process.env['MCP_SESSION_SECRET'] = saved;
    }
  });

  it('refuses and removes an unsigned session when signing is enabled', async () => {
    const store = new UpstashSessionStore({
      ...connection,
      security: { enableSigning: true, signingSecret: 'test-signing-secret-with-enough-length' },
    });
    mockStoredValues.set('session-1', JSON.stringify(createStoredSession()));

    await expect(store.get('session-1')).resolves.toBeNull();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockStoredValues.has('session-1')).toBe(false);
  });
});
