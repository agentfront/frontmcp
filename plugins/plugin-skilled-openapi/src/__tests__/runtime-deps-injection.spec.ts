/**
 * Host runtime-deps injection (the `@frontmcp/edge` integration point).
 *
 * Proves that when a host registers a controller under
 * `SKILLED_OPENAPI_RUNTIME_DEPS_TOKEN`, the plugin's bundle-source factory:
 *   1. feeds the injected cache to the source — so the boot fallback uses KV
 *      (not the filesystem) when a fresh pull fails, and
 *   2. hands back `start()` and `refresh()` via `attach`, so an external
 *      scheduler (Cloudflare Cron Trigger / DO alarm) can start the bundle sync
 *      in an isolate that has served no request, and pull + hot-swap a new bundle.
 *
 * This is the plugin half of the edge auto-update keystone; the
 * SaasPullSource-level behavior (no fs, single-flight, disablePolling) is
 * covered in the adapters' `saas-pull.source.edge.spec.ts`.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { BundleStore } from '@frontmcp/adapters/skills';

import { HiddenOpRegistry } from '../registry/hidden-op.registry';
import SkilledOpenApiPlugin, {
  SKILLED_OPENAPI_RUNTIME_DEPS_TOKEN,
  type SkilledOpenApiRuntimeDeps,
} from '../skilled-openapi.plugin';
import { BundleSyncService } from '../sync/bundle-sync.service';

const bundle = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  bundleId: 'plugin:test',
  version: '1',
  generatedAt: '2026-05-04T00:00:00Z',
  sourceDigest: 'a'.repeat(64),
  services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:9999' }],
  authBindings: { def: { kind: 'none' } },
  skills: [],
  operations: {},
  ...overrides,
});

const fakeLogger = {
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
  child: jest.fn().mockReturnThis(),
};

/** A scope stub whose provider registry resolves only the runtime-deps token. */
function scopeWith(controller: SkilledOpenApiRuntimeDeps) {
  return {
    logger: fakeLogger,
    registerHealthProbe: jest.fn(),
    batchListChanges: async <T>(change: () => T | Promise<T>): Promise<T> => change(),
    skills: {
      notifyListChanged: jest.fn(),
      registerSkillContent: jest.fn(async () => ({ id: 's', unregister: async () => {} })),
      unregisterSkill: jest.fn(async () => false),
    },
    providers: {
      get(token: unknown): unknown {
        if (token === SKILLED_OPENAPI_RUNTIME_DEPS_TOKEN) return controller;
        // Mimic ProviderRegistry#get throwing for unregistered tokens (e.g. the
        // optional telemetry-factory probe), so resolveBundleTelemetry no-ops.
        throw new Error('token not registered');
      },
    },
  };
}

const JWKS_URL = 'https://cloud.example.invalid/.well-known/jwks.json';

// The saas source verifies its pull token against the SaaS's JWKS before every pull.
let jwks: { keys: JWK[] };
let pullToken: string;
beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'saas-1', alg: 'RS256', use: 'sig' }] };
  pullToken = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'saas-1' })
    .setIssuer('https://cloud.example.invalid')
    .setAudience('acme:prod')
    .setExpirationTime('1h')
    .sign(privateKey);
});

/** A fetch that serves the SaaS's JWKS, and `body` for the bundle endpoint. */
const saasServing = (body: unknown) => async (url: unknown) => ({
  status: 200,
  text: async () => JSON.stringify(String(url) === JWKS_URL ? jwks : body),
});

function getSyncFactory() {
  const providers = SkilledOpenApiPlugin.dynamicProviders({
    source: {
      type: 'saas',
      endpoint: 'https://cloud.example.invalid/v1/bundles/acme',
      authToken: pullToken,
      expectedAudience: 'acme:prod',
      jwksUrl: JWKS_URL,
      expectedIssuer: 'https://cloud.example.invalid',
      pollIntervalMs: 20,
    },
    requireSignature: false,
    dev: true,
  });
  return (
    providers.find((p) => (p as { provide: unknown }).provide === BundleSyncService) as {
      useFactory: (...args: unknown[]) => Promise<BundleSyncService>;
    }
  ).useFactory;
}

async function waitFor(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !predicate()) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('skilled-openapi runtime-deps injection', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock = jest.spyOn(global, 'fetch' as never);
  });
  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('feeds the injected cache to the source as boot fallback (no filesystem)', async () => {
    // Network down on boot → the source must fall back to the injected cache.
    fetchMock.mockRejectedValue(new Error('network down'));
    const cached = bundle({ bundleId: 'plugin:cached' });
    const attach = jest.fn();
    const controller: SkilledOpenApiRuntimeDeps = {
      cache: { read: jest.fn(async () => cached as never), write: jest.fn(async () => {}) },
      disablePolling: true,
      attach,
    };

    const store = new BundleStore();
    const sync = await getSyncFactory()(scopeWith(controller), new HiddenOpRegistry(), store);

    // Worker path (disablePolling): no proactive setImmediate boot — a meta-tool
    // drives `ensureReady()`, which starts the source. start() pulls (fails) →
    // reads the injected cache → applies it through the sync service.
    await sync.ensureReady();
    await waitFor(() => store.current() != null);
    expect(store.current()?.bundleId).toBe('plugin:cached');
    expect(controller.cache?.read).toHaveBeenCalled();

    // And a Cron-drivable start() and refresh() were handed back.
    expect(attach).toHaveBeenCalledTimes(1);
    const scheduler = attach.mock.calls[0][0] as { start?: () => Promise<unknown>; refresh?: () => Promise<unknown> };
    expect(typeof scheduler.start).toBe('function');
    expect(typeof scheduler.refresh).toBe('function');
  });

  it('attach exposes a refresh that pulls + hot-swaps + keeps the new bundle', async () => {
    // Boot fails → cache fallback (as above), then the Cron path pulls fresh.
    fetchMock.mockRejectedValue(new Error('network down'));
    const cached = bundle({ bundleId: 'plugin:cached', version: '1' });
    const write = jest.fn(async () => {});
    let captured: { refresh(): Promise<unknown> } | undefined;
    const controller: SkilledOpenApiRuntimeDeps = {
      cache: { read: jest.fn(async () => cached as never), write },
      disablePolling: true,
      attach: (refresher) => {
        captured = refresher;
      },
    };

    const store = new BundleStore();
    const sync = await getSyncFactory()(scopeWith(controller), new HiddenOpRegistry(), store);
    // Worker path (disablePolling): drive the first start+apply via ensureReady().
    await sync.ensureReady();
    await waitFor(() => store.current() != null);
    expect(store.current()?.bundleId).toBe('plugin:cached');

    // Cron Trigger fires → fresh bundle now available from the endpoint.
    const fresh = bundle({ bundleId: 'plugin:fresh', version: '2' });
    fetchMock.mockImplementation(saasServing(fresh) as never);
    await captured?.refresh();

    await waitFor(() => store.current()?.bundleId === 'plugin:fresh');
    expect(store.current()?.bundleId).toBe('plugin:fresh');
    expect(store.current()?.version).toBe('2');
    expect(write).toHaveBeenCalled(); // fresh bundle persisted back to the cache
  });

  it('works without a controller (standard Node path): no attach, fs cache', async () => {
    fetchMock.mockImplementation(saasServing(bundle({ bundleId: 'plugin:node' })) as never);

    // No `providers` resolving the token → resolveRuntimeDeps returns undefined.
    const scope = {
      logger: fakeLogger,
      registerHealthProbe: jest.fn(),
      batchListChanges: async <T>(change: () => T | Promise<T>): Promise<T> => change(),
      skills: { notifyListChanged: jest.fn(), registerSkillContent: jest.fn(), unregisterSkill: jest.fn() },
    };
    const store = new BundleStore();
    const sync = await getSyncFactory()(scope, new HiddenOpRegistry(), store);
    expect(sync).toBeInstanceOf(BundleSyncService);
    await waitFor(() => store.current() != null);
    expect(store.current()?.bundleId).toBe('plugin:node');

    // It polls: a pull after this test would use the real `fetch`
    await (sync as unknown as { source: { stop(): Promise<void> } }).source.stop();
  });
});
