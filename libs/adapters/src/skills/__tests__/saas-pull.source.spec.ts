import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspect } from 'node:util';

import type { FrontMcpLogger } from '@frontmcp/sdk';

import type { ResolvedBundle } from '../bundle/bundle.types';
import type { SaasSourceOptions } from '../source-options';
import { SaasPullSource } from '../sources/saas-pull.source';
import { createSaasTokenIssuer, withSaasJwks, type SaasTokenIssuer } from './saas-token.fixture';

const baseBundle = {
  schemaVersion: 1,
  bundleId: 'saas:test',
  version: '1',
  generatedAt: '2026-05-04T00:00:00Z',
  sourceDigest: 'd'.repeat(64),
  services: [{ id: 'svc', baseUrl: 'https://example.com' }],
  authBindings: { def: { kind: 'none' as const } },
  skills: [{ id: 's', name: 'S', description: 'd', instructions: '# X', operationIds: [] }],
  operations: {},
};

const fakeLogger = {
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
  child: jest.fn().mockReturnThis(),
} as unknown as FrontMcpLogger;

// The pull token is verified against the SaaS's JWKS before every pull, so these
// sources serve the issuer's JWKS and pull with a token it signed.
let issuer: SaasTokenIssuer;
let pullToken: string;
beforeAll(async () => {
  issuer = await createSaasTokenIssuer();
  pullToken = await issuer.token();
});

type Stub = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>;

class FakeSaasSource extends SaasPullSource {
  constructor(
    options: SaasSourceOptions,
    cacheDir: string,
    public stub: Stub,
  ) {
    super(options, cacheDir, fakeLogger);
  }
  protected override async httpGet(url: string, headers: Record<string, string>) {
    return withSaasJwks(issuer, this.stub)(url, headers);
  }
}

const baseOptions = (overrides: Partial<SaasSourceOptions> = {}): SaasSourceOptions => ({
  type: 'saas',
  endpoint: 'https://cloud.example.dev/v1/bundles/acme',
  authToken: pullToken,
  expectedAudience: 'acme:prod',
  pollIntervalMs: 60_000,
  enableWebhook: false,
  jwksUrl: 'https://cloud.example.dev/.well-known/jwks.json',
  expectedIssuer: 'https://cloud.example.dev',
  ...overrides,
});

describe('SaasPullSource', () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saas-pull-'));
  });
  afterEach(async () => {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it('pulls a bundle on start and notifies listeners', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    const events: ResolvedBundle[] = [];
    source.onChange((b) => events.push(b));
    await source.start();
    await source.stop();
    expect(events).toHaveLength(1);
    expect(events[0].bundleId).toBe('saas:test');
  });

  it('sends Authorization: Bearer <authToken>', async () => {
    let seenHeaders: Record<string, string> = {};
    const source = new FakeSaasSource(baseOptions(), tmpDir, async (_u, headers) => {
      seenHeaders = headers;
      return { status: 200, body: JSON.stringify(baseBundle) };
    });
    source.onChange(() => {});
    await source.start();
    await source.stop();
    expect(seenHeaders['Authorization']).toBe(`Bearer ${pullToken}`);
  });

  it('does not cache a pulled bundle until it is asked to keep it', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    source.onChange(() => {});
    await source.start();
    await source.stop();

    await expect(fs.readdir(tmpDir)).resolves.toEqual([]);
  });

  it('keeps a bundle it is asked to keep at <cacheDir>/<expectedAudience>.json', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    source.onChange((bundle) => source.keepBundle(bundle));
    await source.start();
    await source.stop();

    const cached = JSON.parse(await fs.readFile(path.join(tmpDir, 'acme_prod.json'), 'utf8'));
    expect(cached.bundleId).toBe('saas:test');
  });

  it('replaces the kept bundle whole, leaving no partly written file behind', async () => {
    const updated = { ...baseBundle, version: '2.0.0' };
    let pulls = 0;
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(pulls++ === 0 ? baseBundle : updated),
    }));
    source.onChange((bundle) => source.keepBundle(bundle));
    await source.start();
    await source.refresh();
    await source.stop();

    await expect(fs.readdir(tmpDir)).resolves.toEqual(['acme_prod.json']);
    const cached = JSON.parse(await fs.readFile(path.join(tmpDir, 'acme_prod.json'), 'utf8'));
    expect(cached.version).toBe('2.0.0');
  });

  it('keeps the permissions of the cache file it replaces', async () => {
    const cacheFile = path.join(tmpDir, 'acme_prod.json');
    await fs.writeFile(cacheFile, '{}', { mode: 0o600 });
    await fs.chmod(cacheFile, 0o600);
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    source.onChange((bundle) => source.keepBundle(bundle));
    await source.start();
    await source.stop();

    expect((await fs.stat(cacheFile)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await fs.readFile(cacheFile, 'utf8')).bundleId).toBe('saas:test');
  });

  it('leaves no temporary file when the cache file cannot be replaced', async () => {
    await fs.mkdir(path.join(tmpDir, 'acme_prod.json', 'occupied'), { recursive: true });
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    source.onChange((bundle) => source.keepBundle(bundle));
    await source.start();
    await source.stop();

    await expect(fs.readdir(tmpDir)).resolves.toEqual(['acme_prod.json']);
  });

  it('reads back the bundle it kept without pulling, and none when nothing valid is kept', async () => {
    const requests: string[] = [];
    const source = new FakeSaasSource(baseOptions(), tmpDir, async (url) => {
      requests.push(url);
      return { status: 200, body: JSON.stringify(baseBundle) };
    });
    const nothingKept = await source.keptBundle();

    await source.keepBundle({ ...baseBundle, version: '2' } as ResolvedBundle);
    const kept = await source.keptBundle();
    await fs.writeFile(path.join(tmpDir, 'acme_prod.json'), JSON.stringify({ ...baseBundle, skills: [{ id: 'x' }] }));
    const failsTheSchema = await source.keptBundle();

    expect(nothingKept).toBeUndefined();
    expect(kept).toMatchObject({ bundleId: 'saas:test', version: '2' });
    expect(failsTheSchema).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('finishes a pull only once its listeners are done with the bundle', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    const events: string[] = [];
    source.onChange(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push('applied');
    });

    await source.start();
    events.push('start resolved');
    await source.refresh();
    events.push('refresh resolved');
    await source.stop();

    expect(events).toEqual(['applied', 'start resolved', 'applied', 'refresh resolved']);
  });

  it('falls back to cached bundle when pull fails on boot, and tells its listeners why the pull failed', async () => {
    // Pre-seed cache
    const cachedPath = path.join(tmpDir, 'acme_prod.json');
    await fs.writeFile(cachedPath, JSON.stringify(baseBundle), 'utf8');

    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({ status: 503, body: '' }));
    const events: Array<{ bundleId: string; origin: unknown }> = [];
    source.onChange((b, origin) => events.push({ bundleId: b.bundleId, origin }));
    await source.start();
    await source.stop();
    expect(events).toEqual([{ bundleId: 'saas:test', origin: { pullFailure: 'pull responded 503' } }]);
  });

  it('tells its listeners that the cached bundle serves because the JWKS was unavailable', async () => {
    await fs.writeFile(path.join(tmpDir, 'acme_prod.json'), JSON.stringify(baseBundle), 'utf8');
    const source = new (class extends SaasPullSource {
      protected override async httpGet() {
        return { status: 503, body: '' };
      }
    })(baseOptions(), tmpDir, fakeLogger);
    const origins: unknown[] = [];
    source.onChange((_bundle, origin) => origins.push(origin));

    await source.start();
    await source.stop();

    expect(origins).toEqual([
      {
        pullFailure: 'JWKS https://cloud.example.dev/.well-known/jwks.json responded 503',
        tokenFailure: 'jwks_unavailable',
      },
    ]);
  });

  it('tells its pull failure listeners the token check a poll failed on, and none for any other failure', async () => {
    const rotated = await createSaasTokenIssuer('saas-2027');
    let jwksReads = 0;
    let bundleReads = 0;
    const source = new (class extends SaasPullSource {
      protected override async httpGet(url: string) {
        if (url === baseOptions().endpoint) {
          bundleReads++;
          return bundleReads === 2 ? { status: 502, body: '' } : { status: 200, body: JSON.stringify(baseBundle) };
        }
        jwksReads++;
        return { status: 200, body: JSON.stringify(jwksReads <= 2 ? issuer.jwks : rotated.jwks) };
      }
    })(baseOptions({ pollIntervalMs: 20 }), tmpDir, fakeLogger);
    const failures: Array<[string, unknown]> = [];
    source.onPullFailure((reason, tokenFailure) => failures.push([reason, tokenFailure]));

    await source.start();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && failures.length < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await source.stop();

    expect(failures.slice(0, 2)).toEqual([
      ['pull responded 502', undefined],
      [expect.stringContaining('[saas-source] pull token rejected:'), 'unknown_key'],
    ]);
  });

  it('names the endpoint of a pull that fails by its host alone', async () => {
    const endpoint = 'https://cloud.example.dev/bundles/made-up-key?token=made-up-token';
    const source = new (class extends SaasPullSource {
      protected override async httpGet(url: string) {
        if (url !== endpoint) return { status: 200, body: JSON.stringify(issuer.jwks) };
        throw new TypeError(`Failed to parse URL from ${url}`, { cause: { input: url } });
      }
    })(baseOptions({ endpoint }), tmpDir, fakeLogger);

    const error = await source.start().catch((reason: unknown) => reason as Error);
    await source.stop();

    expect((error as Error).message).toContain('Failed to parse URL from https://cloud.example.dev');
    expect(inspect(error, { depth: 9 })).not.toContain('made-up');
  });

  it('hands a pulled bundle to its listeners with no origin', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    const origins: unknown[] = [];
    source.onChange((_bundle, origin) => origins.push(origin));

    await source.start();
    await source.refresh();
    await source.stop();

    expect(origins).toEqual([undefined, undefined]);
  });

  it('throws when both pull AND cache are unavailable', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({ status: 401, body: '' }));
    await expect(source.start()).rejects.toThrow();
  });

  it('keeps polling after a start that failed, and notifies the first pull that succeeds', async () => {
    let calls = 0;
    const source = new FakeSaasSource(baseOptions({ pollIntervalMs: 50 }), tmpDir, async () => {
      calls++;
      return calls === 1 ? { status: 503, body: '' } : { status: 200, body: JSON.stringify(baseBundle) };
    });
    const events: ResolvedBundle[] = [];
    source.onChange((b) => events.push(b));
    await expect(source.start()).rejects.toThrow('initial pull failed and no cached bundle is available');

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && events.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await source.stop();

    expect(events.map((b) => b.bundleId)).toEqual(['saas:test']);
  });

  it('rejects non-2xx HTTP responses', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({ status: 500, body: '' }));
    await expect(source.start()).rejects.toThrow();
  });

  it('polls again after the configured interval and notifies listeners', async () => {
    let calls = 0;
    const source = new FakeSaasSource(baseOptions({ pollIntervalMs: 50 }), tmpDir, async () => {
      calls++;
      return { status: 200, body: JSON.stringify({ ...baseBundle, version: String(calls) }) };
    });
    const events: ResolvedBundle[] = [];
    source.onChange((b) => events.push(b));
    await source.start();
    // Wait for at least one poll iteration after the initial pull.
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && events.length < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await source.stop();
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it('logs the issues the schema check found in a polled bundle', async () => {
    let calls = 0;
    const warn = jest.fn();
    const logger = { ...fakeLogger, warn } as unknown as never;
    const source = new (class extends SaasPullSource {
      constructor() {
        super(baseOptions({ pollIntervalMs: 20 }), tmpDir, logger);
      }
      protected override async httpGet(url: string, headers: Record<string, string>) {
        return withSaasJwks(issuer, async () => {
          calls++;
          const skills = calls === 1 ? baseBundle.skills : [{ id: 'broken' }];
          return { status: 200, body: JSON.stringify({ ...baseBundle, skills }) };
        })(url, headers);
      }
    })();
    source.onChange(() => {});
    await source.start();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && warn.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await source.stop();

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[saas-source\] poll failed: Bundle schema validation failed \(\d+ issue\(s\)\): skills\.0\.name: /,
      ),
    );
  });

  it('names the issues the schema check found when the first pull fails it and nothing is cached', async () => {
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify({ ...baseBundle, skills: [{ id: 'broken' }] }),
    }));

    await expect(source.start()).rejects.toThrow(
      /no cached bundle is available at .+: Bundle schema validation failed \(\d+ issue\(s\)\): skills\.0\.name: /,
    );
    await source.stop();
  });

  it('logs poll failures without throwing', async () => {
    let calls = 0;
    const warn = jest.fn();
    const logger = { ...fakeLogger, warn } as unknown as never;
    const sourceLoggerInjected = new (class extends SaasPullSource {
      constructor() {
        super(baseOptions({ pollIntervalMs: 50 }), tmpDir, logger);
      }
      protected override async httpGet(url: string, headers: Record<string, string>) {
        return withSaasJwks(issuer, async () => {
          calls++;
          if (calls === 1) {
            return { status: 200, body: JSON.stringify(baseBundle) };
          }
          return { status: 502, body: '' };
        })(url, headers);
      }
    })();
    sourceLoggerInjected.onChange(() => {});
    await sourceLoggerInjected.start();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && warn.mock.calls.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await sourceLoggerInjected.stop();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/poll failed/));
  });

  it('reports each poll that fails to its pull failure listeners, but not a start or a refresh, which throw', async () => {
    const source = new FakeSaasSource(baseOptions({ pollIntervalMs: 20 }), tmpDir, async () => ({
      status: 502,
      body: '',
    }));
    const failures: string[] = [];
    const unsubscribe = source.onPullFailure((reason) => failures.push(reason));

    const startFailure = await source.start().catch((e: Error) => e.message);
    const refreshFailure = await source.refresh().catch((e: Error) => e.message);
    const reportedByStartAndRefresh = failures.length;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && failures.length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    unsubscribe();
    const reportedBeforeUnsubscribe = failures.length;
    await new Promise((r) => setTimeout(r, 60));
    await source.stop();

    expect(startFailure).toContain('initial pull failed and no cached bundle is available');
    expect(refreshFailure).toBe('pull responded 502');
    expect(reportedByStartAndRefresh).toBe(0);
    expect(failures[0]).toBe('pull responded 502');
    expect(failures).toHaveLength(reportedBeforeUnsubscribe);
  });

  it('logs a pull failure listener that throws, and keeps polling', async () => {
    const warn = jest.fn();
    let calls = 0;
    const source = new (class extends SaasPullSource {
      constructor() {
        super(baseOptions({ pollIntervalMs: 20 }), tmpDir, { ...fakeLogger, warn } as unknown as never);
      }
      protected override async httpGet(url: string, headers: Record<string, string>) {
        return withSaasJwks(issuer, async () => {
          calls++;
          return calls === 1 ? { status: 200, body: JSON.stringify(baseBundle) } : { status: 502, body: '' };
        })(url, headers);
      }
    })();
    source.onPullFailure(() => {
      throw new Error('listener broke');
    });
    await source.start();

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && calls < 3) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await source.stop();

    expect(calls).toBeGreaterThanOrEqual(3);
    expect(warn).toHaveBeenCalledWith('[saas-source] pull failure listener threw: listener broke');
  });

  it('skips overlapping polls (single-flight)', async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const source = new FakeSaasSource(baseOptions({ pollIntervalMs: 25 }), tmpDir, async () => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      // Hold the call open longer than the poll interval.
      await new Promise((r) => setTimeout(r, 200));
      inFlight--;
      return { status: 200, body: JSON.stringify(baseBundle) };
    });
    source.onChange(() => {});
    await source.start();
    await new Promise((r) => setTimeout(r, 600));
    await source.stop();
    // The initial pull holds for 200ms; subsequent polls should NOT stack
    // up — the single-flight gate keeps inFlight ≤ 1 at any moment.
    expect(maxConcurrent).toBe(1);
  });

  it('makes a refresh that overlaps a pull wait for that pull to be applied, without pulling again', async () => {
    let pulls = 0;
    const source = new FakeSaasSource(baseOptions({ pollIntervalMs: 60_000 }), tmpDir, async () => {
      pulls++;
      await new Promise((r) => setTimeout(r, 100));
      return { status: 200, body: JSON.stringify(baseBundle) };
    });
    const events: string[] = [];
    source.onChange(async () => {
      await new Promise((r) => setTimeout(r, 50));
      events.push('applied');
    });

    const firstRefresh = source.refresh();
    const overlapping = source.refresh().then((bundle) => {
      events.push('overlapping refresh resolved');
      return bundle;
    });
    await Promise.all([firstRefresh, overlapping]);
    await source.stop();

    expect(pulls).toBe(1);
    expect(events).toEqual(['applied', 'overlapping refresh resolved']);
    await expect(overlapping).resolves.toBeUndefined();
  });

  it('logs a bundle it cannot keep (unwritable cacheDir) without failing the pull', async () => {
    const warn = jest.fn();
    const logger = { ...fakeLogger, warn } as unknown as never;
    // /dev/null/badpath is not writable — mkdir will fail.
    const sourceCustom = new (class extends SaasPullSource {
      constructor() {
        super(baseOptions(), '/dev/null/badpath', logger);
      }
      protected override async httpGet(url: string, headers: Record<string, string>) {
        return withSaasJwks(issuer, async () => ({ status: 200, body: JSON.stringify(baseBundle) }))(url, headers);
      }
    })();
    const events: ResolvedBundle[] = [];
    sourceCustom.onChange(async (bundle) => {
      await sourceCustom.keepBundle(bundle);
      events.push(bundle);
    });
    await sourceCustom.start();
    await sourceCustom.stop();
    expect(events).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cache persist failed/));
  });

  it('uses DEFAULT_CACHE_DIR when cacheDir is undefined', async () => {
    // We can't easily clean up the default directory, so just assert the
    // pull succeeds and persistCache doesn't throw.
    const source = new FakeSaasSource(baseOptions(), undefined as never, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    const events: ResolvedBundle[] = [];
    source.onChange((b) => events.push(b));
    await source.start();
    await source.stop();
    expect(events).toHaveLength(1);
  });

  it('falls back to cached bundle on second start when fresh pull fails', async () => {
    // First run: the bundle is applied, so it is kept.
    const seedSource = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify(baseBundle),
    }));
    seedSource.onChange((bundle) => seedSource.keepBundle(bundle));
    await seedSource.start();
    await seedSource.stop();

    // Second run: pull fails, but cache is on disk
    const followupSource = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 503,
      body: '',
    }));
    const events: ResolvedBundle[] = [];
    followupSource.onChange((b) => events.push(b));
    await followupSource.start();
    await followupSource.stop();
    expect(events).toHaveLength(1);
    expect(events[0].bundleId).toBe('saas:test');
  });

  it('falls back to the last bundle kept on a start that cannot pull, not to a later pull that was never kept', async () => {
    let version = '1.0.0';
    const firstRun = new FakeSaasSource(baseOptions(), tmpDir, async () => ({
      status: 200,
      body: JSON.stringify({ ...baseBundle, version }),
    }));
    firstRun.onChange(async (bundle) => {
      if (bundle.version === '1.0.0') await firstRun.keepBundle(bundle);
    });
    await firstRun.start();
    version = '2.0.0';
    await firstRun.refresh();
    await firstRun.stop();

    const offlineRun = new FakeSaasSource(baseOptions(), tmpDir, async () => ({ status: 503, body: '' }));
    const events: ResolvedBundle[] = [];
    offlineRun.onChange((bundle) => {
      events.push(bundle);
    });
    await offlineRun.start();
    await offlineRun.stop();

    expect(events.map((bundle) => bundle.version)).toEqual(['1.0.0']);
  });

  it('parses YAML response body', async () => {
    const yamlBody = `schemaVersion: 1
bundleId: saas:yaml
version: '1'
generatedAt: '2026-05-04T00:00:00Z'
sourceDigest: ${'e'.repeat(64)}
services:
  - id: svc
    baseUrl: https://example.com
authBindings:
  def: { kind: none }
skills:
  - id: s
    name: S
    description: d
    instructions: '# X'
    operationIds: []
operations: {}
`;
    const source = new FakeSaasSource(baseOptions(), tmpDir, async () => ({ status: 200, body: yamlBody }));
    const events: ResolvedBundle[] = [];
    source.onChange((b) => events.push(b));
    await source.start();
    await source.stop();
    expect(events).toHaveLength(1);
    expect(events[0].bundleId).toBe('saas:yaml');
  });
});
