import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { addressesOf, freePort, type ServerAddresses } from '../../../demo-e2e-enterprise-auth/e2e/support/mcp-server';

const ROOT_DIR = path.resolve(__dirname, '../../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '../../fixture-enterprise-auth');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs/cli/dist/src/core/cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules/.bin/wrangler');
const START_LIMIT_MS = 150_000;

/** What `options.ts` of demo-e2e-enterprise-auth reads. */
export type WorkerSettings = Record<string, string>;

/** Build the fixture; the answer puts the committed wrangler.toml back, to which a build adds its bindings. */
export function buildWorker(settings: WorkerSettings): () => void {
  if (!fs.existsSync(FRONTMCP_BIN)) throw new Error(`${FRONTMCP_BIN} is missing: run \`yarn nx build cli\` first`);
  const committed = fs.readFileSync(WRANGLER_TOML, 'utf8');
  for (const folder of ['dist', '.wrangler']) {
    fs.rmSync(path.join(FIXTURE_DIR, folder), { recursive: true, force: true });
  }
  execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error', ...settings },
    stdio: 'pipe',
  });
  return () => fs.writeFileSync(WRANGLER_TOML, committed);
}

/** The built fixture in workerd. Every start is a fresh isolate on the same Durable Objects. */
export class EnterpriseAuthWorker {
  private constructor(
    readonly addresses: ServerAddresses,
    private readonly process: ChildProcess,
  ) {}

  /** Start it, on the port of an earlier one or on a free one. */
  static async start(settings: WorkerSettings, port?: number): Promise<EnterpriseAuthWorker> {
    const usedPort = port ?? (await freePort());
    const baseUrl = `http://127.0.0.1:${usedPort}`;
    const configured = { FRONTMCP_PUBLIC_URL: baseUrl, ...settings };
    const vars = Object.entries(configured).flatMap(([name, value]) => ['--var', `${name}:${value}`]);
    const wrangler = spawn(WRANGLER_BIN, ['dev', '--port', String(usedPort), '--ip', '127.0.0.1', ...vars], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      detached: true,
      stdio: 'pipe',
    });
    let log = '';
    wrangler.stdout.on('data', (chunk: Buffer) => (log += chunk));
    wrangler.stderr.on('data', (chunk: Buffer) => (log += chunk));
    try {
      await untilReady(baseUrl, wrangler);
      return new EnterpriseAuthWorker(await addressesOf(baseUrl), wrangler);
    } catch (error) {
      await stopGroup(wrangler);
      throw new Error(`the Worker did not start:\n${log.slice(-4000)}`, { cause: error });
    }
  }

  get port(): number {
    return Number(new URL(this.addresses.baseUrl).port);
  }

  stop(): Promise<void> {
    return stopGroup(this.process);
  }
}

async function untilReady(baseUrl: string, wrangler: ChildProcess): Promise<void> {
  const deadline = Date.now() + START_LIMIT_MS;
  while (Date.now() < deadline) {
    if (wrangler.exitCode !== null) throw new Error(`wrangler ended with ${wrangler.exitCode}`);
    const answer = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (answer?.ok) return;
    await pause(250);
  }
  throw new Error(`no answer within ${START_LIMIT_MS} ms`);
}

/** End wrangler and the workerd in its process group, which may outlive it. */
async function stopGroup(wrangler: ChildProcess): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-(wrangler.pid ?? 0), name);
    } catch {
      // The group is gone
    }
  };
  const hasEnded = () => wrangler.exitCode !== null || wrangler.signalCode !== null;
  signal('SIGTERM');
  for (let waited = 0; !hasEnded() && waited < 10_000; waited += 100) await pause(100);
  signal('SIGKILL');
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
