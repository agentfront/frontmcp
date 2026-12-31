import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const PROJECT_DIR = resolve(__dirname, '../..');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PROTOCOL_20260728 = '2026-07-28';
const SESSION_SECRET = 'cf-runs-e2e-secret-0123456789-0123456789';

export type RunsStoreType = 'cloudflare-d1' | 'cloudflare-durable-object' | 'auto';

/** One isolate of the Worker: each has its own memory, and both share the stores and the objects of the runs. */
export type Isolate = 'isolate-1' | 'isolate-2';

export interface RpcAnswer {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export interface Task extends Record<string, unknown> {
  taskId: string;
  status: string;
  statusMessage?: string;
  inputRequests?: Record<string, unknown>;
  result?: { structuredContent?: Record<string, unknown> };
}

export interface CallOptions {
  isolate?: Isolate;
  token?: string;
  path?: string;
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A runs fixture, bundled by `wrangler deploy --dry-run` as it would be deployed; returns the bundle's folder. */
export async function bundleRunsWorker(fixture = 'fixture-runs'): Promise<string> {
  const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-runs-worker-'));
  await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: resolve(PROJECT_DIR, fixture),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
  });
  return bundleDir;
}

/** The bundled fixture in workerd as two isolates, whose stores and objects a restart opens again. */
export class RunsWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: (secret: string) => Promise<Miniflare>,
    private readonly stateDir: string,
    readonly log: string[],
  ) {}

  static async start(bundleDir: string, storeType: RunsStoreType, main = 'worker.js'): Promise<RunsWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-runs-state-'));
    const log: string[] = [];
    const isolate = (name: Isolate, secret: string, scriptName?: Isolate) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, main) }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { FRONTMCP_DB: 'runs-e2e' },
      durableObjects: {
        FRONTMCP_STORE: { className: 'FrontMcpStore', scriptName, useSQLite: true },
        FRONTMCP_RUNS: { className: 'FrontMcpRun', scriptName, useSQLite: true },
      },
      bindings: { STORE_TYPE: storeType, MCP_SESSION_SECRET: secret },
    });
    const open = async (secret: string) => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({
          workers: [isolate('isolate-1', secret), isolate('isolate-2', secret, 'isolate-1')],
          handleStructuredLogs: ({ message }) => log.push(`${message}\n`),
        }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new RunsWorker(await open(SESSION_SECRET), open, stateDir, log);
  }

  /** Stop both isolates and the objects, whatever they run, and start them again on the same stores. */
  async restart(secret = SESSION_SECRET): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open(secret);
  }

  /** Call the Worker as its Cron Trigger does; answers how the platform counts the call. */
  async tick(isolate: Isolate = 'isolate-1'): Promise<string> {
    const worker = await this.miniflare.getWorker(isolate);
    return (await worker.scheduled({ cron: '* * * * *' })).outcome;
  }

  async rpc(method: string, params: Record<string, unknown>, options: CallOptions = {}): Promise<RpcAnswer> {
    const { isolate = 'isolate-1', token = 'desk-key', path = '/mcp' } = options;
    const worker = await this.miniflare.getWorker(isolate);
    const response = await worker.fetch(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': method,
        ...(typeof (params['name'] ?? params['taskId']) === 'string' && {
          'mcp-name': String(params['name'] ?? params['taskId']),
        }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728,
            'io.modelcontextprotocol/clientInfo': { name: 'runs-e2e', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {
              elicitation: {},
              extensions: { 'io.modelcontextprotocol/tasks': {} },
            },
          },
        },
      }),
    });
    const body = await response.text();
    const data = body.split('\n').find((line) => line.startsWith('data:'));
    return JSON.parse(data ? data.slice('data:'.length) : body) as RpcAnswer;
  }

  async startTask(name: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<string> {
    const answer = await this.rpc('tools/call', { name, arguments: args }, options);
    const task = answer.result as Task | undefined;
    if (!task?.taskId) throw new Error(`${name} started no task: ${JSON.stringify(answer)}\n${this.log.join('')}`);
    return task.taskId;
  }

  async callTool(name: string, args: Record<string, unknown>, options: CallOptions = {}) {
    const { result } = await this.rpc('tools/call', { name, arguments: args }, options);
    return result as { structuredContent?: Record<string, unknown>; isError?: boolean } | undefined;
  }

  async task(taskId: string, options: CallOptions = {}): Promise<Task> {
    const answer = await this.rpc('tasks/get', { taskId }, options);
    if (!answer.result) throw new Error(`tasks/get answered ${JSON.stringify(answer.error)}`);
    return answer.result as Task;
  }

  /** The task once it has another status than `working`. */
  async settledTask(taskId: string, options: CallOptions = {}, withinMs = 30_000): Promise<Task> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const task = await this.task(taskId, options);
      if (task.status !== 'working') return task;
      if (Date.now() > deadline) throw new Error(`The task is still working:\n${this.log.join('').slice(-4000)}`);
      await pause(200);
    }
  }

  /** Starts a run of a job or, with `tool` 'execute_workflow', of a workflow in the background. */
  async startRun(name: string, input: Record<string, unknown>, tool = 'execute_job'): Promise<string> {
    const started = await this.callTool(tool, { name, input, background: true });
    const runId = started?.structuredContent?.['runId'];
    if (typeof runId !== 'string') {
      throw new Error(`${name} did not start: ${JSON.stringify(started)}\n${this.log.join('').slice(-4000)}`);
    }
    return runId;
  }

  async statusOfRun(runId: string, options: CallOptions = {}) {
    return (await this.callTool('get_job_status', { runId }, options))?.structuredContent;
  }

  /** The run once it ended. */
  async endedRun(runId: string, options: CallOptions = {}, withinMs = 30_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const run = await this.statusOfRun(runId, options);
      if (run && !['pending', 'running', 'retrying'].includes(String(run['state']))) return run;
      if (Date.now() > deadline) {
        throw new Error(`The run is still ${run?.['state']}:\n${this.log.join('').slice(-4000)}`);
      }
      await pause(200);
    }
  }

  async runsOf(key: string): Promise<number> {
    return (await this.callTool('runs_of', { key }))?.structuredContent?.['runs'] as number;
  }

  /** Resolves once the code of the call ran `count` times. */
  async untilRan(key: string, count = 1, withinMs = 20_000): Promise<void> {
    const deadline = Date.now() + withinMs;
    while ((await this.runsOf(key)) < count) {
      if (Date.now() > deadline) throw new Error(`"${key}" did not run:\n${this.log.join('').slice(-4000)}`);
      await pause(100);
    }
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}
