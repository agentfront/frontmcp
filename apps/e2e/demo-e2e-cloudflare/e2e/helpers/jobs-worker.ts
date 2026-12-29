import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FIXTURE_DIR = resolve(__dirname, '../../fixture-jobs');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const STORE_CLASS = 'FrontMcpStore';
const PROTOCOL_20260728 = '2026-07-28';

export type JobsStoreType = 'cloudflare-d1' | 'cloudflare-durable-object';

/** One isolate of the Worker: each has its own memory, and both share the D1 database and the Durable Object. */
export type Isolate = 'isolate-1' | 'isolate-2';

export interface ToolAnswer {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface CallOptions {
  isolate?: Isolate;
  token?: string;
  idempotencyKey?: string;
}

/** The jobs fixture, bundled by `wrangler deploy --dry-run` as it would be deployed; returns the bundle's folder. */
export async function bundleJobsWorker(): Promise<string> {
  const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-jobs-worker-'));
  await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
  });
  return bundleDir;
}

/** The bundled fixture in workerd as two isolates, whose stores are kept in a folder that a restart opens again. */
export class JobsWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: () => Promise<Miniflare>,
    private readonly stateDir: string,
    private readonly runtimeLog: string[],
  ) {}

  static async start(
    bundleDir: string,
    storeType: JobsStoreType,
    admission: { concurrency: number; memoryMb?: number; scope?: 'process' } = { concurrency: 1 },
  ): Promise<JobsWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-jobs-state-'));
    const runtimeLog: string[] = [];
    const isolate = (name: Isolate, scriptName?: Isolate) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { FRONTMCP_DB: 'jobs-e2e' },
      durableObjects: { FRONTMCP_STORE: { className: STORE_CLASS, scriptName, useSQLite: true } },
      bindings: { STORE_TYPE: storeType, ADMISSION: admission },
    });
    const open = async () => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({
          workers: [isolate('isolate-1'), isolate('isolate-2', 'isolate-1')],
          handleStructuredLogs: ({ message }) => runtimeLog.push(`${message}\n`),
        }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new JobsWorker(await open(), open, stateDir, runtimeLog);
  }

  /** Stop both isolates, whatever they run, and start two with empty memory on the same stores. */
  async restart(): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open();
  }

  async callTool(name: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<ToolAnswer> {
    const { isolate = 'isolate-1', token = 'desk-key', idempotencyKey } = options;
    const worker = await this.miniflare.getWorker(isolate);
    const response = await worker.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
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
            ...(idempotencyKey && { 'frontmcp/idempotency-key': idempotencyKey }),
          },
        },
      }),
    });
    const body = await response.text();
    const data = body.split('\n').find((line) => line.startsWith('data:'));
    const message = JSON.parse(data ? data.slice('data:'.length) : body) as { result?: ToolAnswer };
    if (!message.result) {
      throw new Error(`tools/call ${name} answered ${response.status}: ${body}\n${this.runtimeLog.join('')}`);
    }
    return message.result;
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}
