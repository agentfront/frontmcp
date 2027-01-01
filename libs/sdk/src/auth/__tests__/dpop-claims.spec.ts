/**
 * Where a server remembers the DPoP proofs it accepted: in the token storage of local and remote mode, else in the
 * store its signed requests are remembered in, so every instance that shares it refuses a proof used before.
 */
import {
  CloudflareKvStorageAdapter,
  createNamespacedStorage,
  MemoryStorageAdapter,
  resetRuntimeContext,
  setWorkerBindings,
  StorageNotSupportedError,
  type StorageAdapter,
} from '@frontmcp/utils';

import { createTestD1Database } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { type ScopeEntry } from '../../common';
import { CLAIM_TIMEOUT_MS, SharedClaims, type ClaimStorage } from '../../storage/shared-claims';
import { DpopProofClaims, dpopProofClaimsOf, DpopProofNotCheckedError } from '../dpop-claims';

const proof = { key: 'dpop:proof-1', issuer: 'https://idp.example.com', ttlMs: 361_000 };

const loggerOf = () => ({ warn: jest.fn(), error: jest.fn() });

async function memoryStore(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

/** The claims of one instance of the server `serverName` in `store`. */
const instanceOn = (store: ClaimStorage, serverName = 'desk', logger = loggerOf()) =>
  new DpopProofClaims(serverName, logger, new SharedClaims(async () => store));

function scopeOf(metadata: Record<string, unknown> = {}, tokenStorageAdapter?: StorageAdapter) {
  const logger = loggerOf();
  const disposers: Array<() => unknown> = [];
  const scope = {
    id: 'root',
    logger,
    metadata: { info: { name: 'desk', version: '1.0.0' }, ...metadata },
    auth: { options: { mode: tokenStorageAdapter ? 'local' : 'transparent' }, tokenStorageAdapter },
    onDispose: (dispose: () => unknown) => disposers.push(dispose),
  } as unknown as ScopeEntry;
  return { scope, logger, dispose: () => Promise.all(disposers.map((run) => run())) };
}

/** A token storage of its own, which is no MemoryStorageAdapter, as the store of a database is none. */
const tokensIn = (store: StorageAdapter) => createNamespacedStorage(store, 'tokens') as unknown as StorageAdapter;

afterEach(() => {
  setWorkerBindings({});
  delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
  resetRuntimeContext();
});

describe('a used DPoP proof', () => {
  it('is new for one of the requests that bring it to several instances at once', async () => {
    const store = await memoryStore();

    const answers = await Promise.all(Array.from({ length: 6 }, () => instanceOn(store).take(proof)));

    expect(answers.filter((isNew) => isNew)).toHaveLength(1);
  });

  it('is kept under a hash, for as long as it could be accepted', async () => {
    const store = await memoryStore();
    await instanceOn(store).take(proof);

    const [key] = await store.keys('*');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await store.ttl(key)).toBe(361);
  });

  it('counts for one server and one issuer in a store that others use too', async () => {
    const store = await memoryStore();
    expect(await instanceOn(store).take(proof)).toBe(true);

    expect(await instanceOn(store, 'front-desk').take(proof)).toBe(true);
    expect(await instanceOn(store).take({ ...proof, issuer: 'https://partner.example.com' })).toBe(true);
    expect(await instanceOn(store).take({ ...proof, issuer: undefined })).toBe(true);
    expect(await instanceOn(store).take(proof)).toBe(false);
  });
});

describe('a store that does not say whether a proof was used', () => {
  it('refuses the request with 503 and a code, and is asked again for the next', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'setIfAbsent').mockRejectedValueOnce(new Error('db-7.internal: connection lost'));
    const logger = loggerOf();
    const claims = instanceOn(store, 'desk', logger);

    const refusal = await claims.take(proof).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ statusCode: 503, code: 'DPOP_PROOF_NOT_CHECKED', isPublic: true });
    expect(String(refusal)).not.toContain('db-7.internal');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('db-7.internal: connection lost'));
    expect(await claims.take(proof)).toBe(true);
  });

  it('holds only the request it does not answer, and that one no longer than a claim may take', async () => {
    jest.useFakeTimers();
    try {
      const store = await memoryStore();
      jest.spyOn(store, 'setIfAbsent').mockReturnValueOnce(new Promise(() => undefined));
      const claims = instanceOn(store);
      const refused = jest.fn();
      void claims.take(proof).catch(refused);

      expect(await claims.take({ ...proof, key: 'dpop:proof-2' })).toBe(true);
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS - 1);
      expect(refused).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      expect(refused).toHaveBeenCalledWith(expect.objectContaining({ code: 'DPOP_PROOF_NOT_CHECKED' }));
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the store of a server', () => {
  const d1 = { type: 'cloudflare-d1' };

  /** The keys of the rows in the `frontmcp_kv` table of a Worker's D1 database. */
  async function rowsIn(database: ReturnType<typeof createTestD1Database>): Promise<string[]> {
    const { results } = await database.prepare('SELECT key FROM frontmcp_kv').all<{ key: string }>();
    return results.map(({ key }) => key);
  }

  it.each([
    ['jobs.store', { jobs: { enabled: false, store: d1 } }, /^mcp:jobs:dpop:[0-9a-f]{64}$/],
    ['events.store', { events: { store: d1 } }, /^mcp:events:dpop:[0-9a-f]{64}$/],
    ['idempotency.store', { idempotency: { store: d1 } }, /^mcp:idempotency:[0-9a-f]{16}:dpop:[0-9a-f]{64}$/],
  ])('is the D1 database %s names, which another instance reads', async (_option, metadata, key) => {
    const database = createTestD1Database();
    setWorkerBindings({ FRONTMCP_DB: database });

    expect(await dpopProofClaimsOf(scopeOf(metadata).scope).take(proof)).toBe(true);
    expect(await dpopProofClaimsOf(scopeOf(metadata).scope).take(proof)).toBe(false);

    expect(await rowsIn(database)).toEqual([expect.stringMatching(key)]);
  });

  it('is the token storage of local and remote mode, whatever store the server has', async () => {
    const database = createTestD1Database();
    setWorkerBindings({ FRONTMCP_DB: database });
    const tokens = await memoryStore();
    const claimsOf = () => dpopProofClaimsOf(scopeOf({ idempotency: { store: d1 } }, tokensIn(tokens)).scope);

    expect(await claimsOf().take(proof)).toBe(true);
    expect(await claimsOf().take(proof)).toBe(false);

    expect(await tokens.keys('*')).toEqual([expect.stringMatching(/^tokens:mcp:jobs:dpop:[0-9a-f]{64}$/)]);
  });

  it("is the server's own when the token storage has no write for one caller only", async () => {
    const values = new Map<string, string>();
    const namespace = {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string) => void values.set(key, value),
      delete: async (key: string) => void values.delete(key),
      list: async () => ({ keys: [], list_complete: true }),
    };
    const tokens = new CloudflareKvStorageAdapter({ namespace } as never);
    await tokens.connect();
    setWorkerBindings({ FRONTMCP_DB: createTestD1Database() });
    const instances = [0, 1, 2].map(() => scopeOf({ idempotency: { store: d1 } }, tokens));
    const copies = Array.from({ length: 30 }, (_, index) => instances[index % 3]);
    const answers = await Promise.all(copies.map(({ scope }) => dpopProofClaimsOf(scope).take(proof)));

    expect(answers.filter((isNew) => isNew)).toHaveLength(1);
    expect(instances.flatMap(({ logger }) => logger.warn.mock.calls)).toEqual([]);

    const { scope, logger } = scopeOf({}, tokens);
    expect(await dpopProofClaimsOf(scope).take(proof)).toBe(true);
    expect(await dpopProofClaimsOf(scope).take(proof)).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("the store can't claim one"));
  });

  it('is this process without one, which the log says with a way out where instances come and go', async () => {
    const longLived = scopeOf();
    expect(await dpopProofClaimsOf(longLived.scope).take(proof)).toBe(true);
    expect(await dpopProofClaimsOf(longLived.scope).take(proof)).toBe(false);
    expect(longLived.logger.warn).not.toHaveBeenCalled();
    await longLived.dispose();

    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
    const { scope, logger } = scopeOf();
    dpopProofClaimsOf(scope);
    expect(dpopProofClaimsOf(scope)).toBe(dpopProofClaimsOf(scope));

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [[warning]] = logger.warn.mock.calls;
    expect(warning).toContain('DPoP proofs: the server has no store its instances share');
    expect(warning).toContain("idempotency: { store: { type: 'cloudflare-d1' } }, which needs no idempotent tool");
  });

  it('stops the start of a distributed server without one, unless each instance may remember its own', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
    resetRuntimeContext();
    expect(() => dpopProofClaimsOf(scopeOf().scope)).toThrow(
      'DPoP proofs: the server has no store its instances share',
    );

    const { scope, logger } = scopeOf({ idempotency: { allowPerInstanceReplay: true } });
    expect(await dpopProofClaimsOf(scope).take(proof)).toBe(true);
    expect(await dpopProofClaimsOf(scope).take(proof)).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('takes no proof of a distributed server when it cannot claim one', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
    resetRuntimeContext();
    const store = await memoryStore();
    const unsupported = new StorageNotSupportedError('ifNotExists', 'this storage');
    jest.spyOn(store, 'set').mockRejectedValue(unsupported);
    jest.spyOn(store, 'setIfAbsent').mockRejectedValue(unsupported);
    const { scope, logger } = scopeOf({}, tokensIn(store));

    await expect(dpopProofClaimsOf(scope).take(proof)).rejects.toBeInstanceOf(DpopProofNotCheckedError);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('allowPerInstanceReplay'));
  });

  it('is closed with the scope', async () => {
    const { scope, dispose } = scopeOf();
    await dpopProofClaimsOf(scope).take(proof);
    const disconnect = jest.spyOn(MemoryStorageAdapter.prototype, 'disconnect');

    await dispose();

    expect(disconnect).toHaveBeenCalledTimes(1);
    disconnect.mockRestore();
  });
});
