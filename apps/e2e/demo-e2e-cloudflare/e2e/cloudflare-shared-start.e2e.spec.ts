/**
 * E2E: the first requests of a Worker share one start of its server, on the Workers runtime.
 *
 * The fixture reads its catalog from a slow address when it starts. The request that comes first starts the server; one
 * that comes meanwhile waits for that start, and both are served by it, as is every later one.
 */
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../..');
const FIXTURE_DIR = resolve(__dirname, '../fixture-shared-start');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const CATALOG_DELAY_MS = 1500;

describe('E2E: the start of a Worker that several requests share', () => {
  let bundleDir: string;
  let miniflare: Miniflare;
  let catalogReads = 0;
  let catalogRead: () => void;
  const catalogAsked = new Promise<void>((resolveAsked) => (catalogRead = resolveAsked));

  beforeAll(async () => {
    bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-shared-start-'));
    await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
    });
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: bundleDir,
        modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
        compatibilityDate: '2024-11-11',
        compatibilityFlags: ['nodejs_compat'],
        bindings: { CATALOG_URL: 'https://catalog.example.com/' },
        outboundService: async () => {
          catalogReads++;
          catalogRead();
          await new Promise((resolveDelay) => setTimeout(resolveDelay, CATALOG_DELAY_MS));
          return new Response('spring catalog') as never;
        },
      }),
    );
    await miniflare.ready;
  }, 240_000);

  afterAll(async () => {
    await miniflare?.dispose();
    if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
  });

  async function readCatalog(id: number): Promise<{ status: number; text: string }> {
    const response = await miniflare.dispatchFetch('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read_catalog', arguments: {} },
      }),
    });
    return { status: response.status, text: await response.text() };
  }

  it('serves the request that started the server, one that came meanwhile, and a later one', async () => {
    const first = readCatalog(1);
    await catalogAsked;
    const second = readCatalog(2);

    const answers = [await first, await second, await readCatalog(3)];

    expect(answers).toEqual(answers.map(() => ({ status: 200, text: expect.stringContaining('spring catalog') })));
    expect(catalogReads).toBe(1);
  }, 60_000);
});
