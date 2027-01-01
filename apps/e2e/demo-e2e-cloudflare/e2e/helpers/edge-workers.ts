import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const E2E_DIR = resolve(__dirname, '../..');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const JSON_RPC_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
/** An address for documentation (RFC 5737), on no list of a fixture. */
const CLIENT_ADDRESS = '198.51.100.7';

/** A Worker of the fixture's bundle: its bindings, and the Durable Object classes it binds. */
export interface EdgeWorkerOptions {
  bindings: Record<string, string>;
  durableObjects?: Record<string, string>;
}

export interface JsonRpcAnswer<Result = Record<string, unknown>> {
  response: Response;
  result?: Result;
  error?: { code: number; message: string };
}

/**
 * A `createEdgeMcp()` fixture, bundled by `wrangler deploy --dry-run` as it would be deployed, and run in workerd as
 * several Workers with bindings of their own, each in its own isolate.
 */
export class EdgeWorkers {
  private constructor(
    private readonly miniflare: Miniflare,
    private readonly bundleDir: string,
    private readonly runtimeLog: string[],
    private readonly entryUrl: URL,
  ) {}

  static async start(fixture: string, workers: Record<string, EdgeWorkerOptions>): Promise<EdgeWorkers> {
    const bundleDir = await mkdtemp(join(tmpdir(), `frontmcp-${fixture}-`));
    await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
      cwd: join(E2E_DIR, fixture),
      // Wrangler writes the NODE_ENV of the build into the bundle, and Jest's is `test`
      env: { ...process.env, NODE_ENV: 'production', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
    });
    const runtimeLog: string[] = [];
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        workers: Object.entries(workers).map(([name, { bindings, durableObjects = {} }]) => ({
          name,
          modulesRoot: bundleDir,
          modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
          compatibilityDate: '2024-11-11',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: Object.fromEntries(
            Object.entries(durableObjects).map(([binding, className]) => [binding, { className, useSQLite: true }]),
          ),
          bindings,
        })),
        handleStructuredLogs: ({ message }) => runtimeLog.push(`${message}\n`),
      }),
    );
    return new EdgeWorkers(miniflare, bundleDir, runtimeLog, await miniflare.ready);
  }

  /** What the Workers printed. */
  get log(): string {
    return this.runtimeLog.join('');
  }

  /**
   * A request to a Worker by name. It carries a client address, as every request that Cloudflare hands to a Worker does;
   * a Worker reached through Miniflare's `getWorker()` gets none, and a server with a deny list refuses such a request.
   */
  async fetch(worker: string, url: string, init?: RequestInit): Promise<Response> {
    const fetcher = await this.miniflare.getWorker(worker);
    const headers = new Headers(init?.headers);
    if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', CLIENT_ADDRESS);
    return fetcher.fetch(url, { redirect: 'manual', ...init, headers } as never) as unknown as Promise<Response>;
  }

  /** A request to the first Worker over its local socket, which takes an `Origin` header that Miniflare's own `fetch` refuses. */
  fetchFirst(path: string, init?: RequestInit): Promise<Response> {
    return fetch(new URL(path, this.entryUrl), init);
  }

  /** One JSON-RPC request, whose answer comes as JSON or as one SSE event. */
  async call<Result = Record<string, unknown>>(
    worker: string,
    url: string,
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): Promise<JsonRpcAnswer<Result>> {
    const response = await this.fetch(worker, url, {
      method: 'POST',
      headers: { ...JSON_RPC_HEADERS, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await response.text();
    const event = text.split('\n').find((line) => line.startsWith('data:'));
    const message = JSON.parse(event ? event.slice('data:'.length) : text) as Omit<JsonRpcAnswer<Result>, 'response'>;
    return { response, result: message.result, error: message.error };
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.bundleDir, { recursive: true, force: true });
  }
}
