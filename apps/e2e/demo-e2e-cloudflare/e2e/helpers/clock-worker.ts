import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FIXTURE_DIR = resolve(__dirname, '../../fixture-clock');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PROTOCOL_20260728 = '2026-07-28';
const SESSION_SECRET = 'cf-clock-e2e-secret-0123456789-0123456789';

export type ClockStoreType = 'cloudflare-d1' | 'cloudflare-durable-object';

/** One isolate of the Worker: each has its own memory, and both share the D1 database and the Durable Object. */
export type Isolate = 'isolate-1' | 'isolate-2';

/** The clock fixture, bundled by `wrangler deploy --dry-run` as it would be deployed; returns the bundle's folder. */
export async function bundleClockWorker(): Promise<string> {
  const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-clock-worker-'));
  await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
  });
  return bundleDir;
}

/** The bundled fixture in workerd as two isolates, whose stores are kept in a folder that a restart opens again. */
export class ClockWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: () => Promise<Miniflare>,
    private readonly stateDir: string,
  ) {}

  static async start(bundleDir: string, storeType: ClockStoreType): Promise<ClockWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-clock-state-'));
    const isolate = (name: Isolate, scriptName?: Isolate) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { FRONTMCP_DB: 'clock-e2e' },
      durableObjects: {
        FRONTMCP_STORE: { className: 'FrontMcpStore', scriptName, useSQLite: true },
        FRONTMCP_RUNS: { className: 'FrontMcpRun', scriptName, useSQLite: true },
      },
      bindings: { STORE_TYPE: storeType, MCP_SESSION_SECRET: SESSION_SECRET },
    });
    const open = async () => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({ workers: [isolate('isolate-1'), isolate('isolate-2', 'isolate-1')] }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new ClockWorker(await open(), open, stateDir);
  }

  /** Stop both isolates, whatever they run, and start two with empty memory on the same stores. */
  async restart(): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open();
  }

  /** Call the Worker as its Cron Trigger does; answers how the platform counts the call. */
  async tick(isolate: Isolate): Promise<string> {
    const worker = await this.miniflare.getWorker(isolate);
    return (await worker.scheduled({ cron: '* * * * *' })).outcome;
  }

  async request(path: string, init: { method: string; headers?: Record<string, string>; body?: string }) {
    const worker = await this.miniflare.getWorker('isolate-1');
    const response = await worker.fetch(`http://localhost${path}`, init);
    return { status: response.status, body: await response.text() };
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, number>> {
    const { status, body } = await this.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer desk-key',
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const data = body.split('\n').find((line) => line.startsWith('data:'));
    const message = JSON.parse(data ? data.slice('data:'.length) : body);
    if (!message.result?.structuredContent) throw new Error(`tools/call ${name} answered ${status}: ${body}`);
    return message.result.structuredContent;
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}
