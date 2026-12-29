import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, readFile, rm, runCmd, writeFile } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FIXTURE_DIR = resolve(__dirname, '../../fixture-events');
const WRANGLER_TOML = join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PROVIDER = 'https://idp.example.com';
const CALLBACK_HOST = 'hooks.example.com';
const COMPATIBILITY = {
  compatibilityDate: '2024-11-11',
  compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
};

/** Calls the Worker `x-isolate` names and is done after `x-ends-after` ms, which ends that Worker's request too. */
const ENDING_CALLER = `export default {
  async fetch(request, env) {
    const answer = env[request.headers.get('x-isolate')].fetch(request.clone());
    answer.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, Number(request.headers.get('x-ends-after'))));
    return new Response('ended');
  },
};`;

export type EventsStore = 'd1' | 'durable-object';

/** Isolates of the Worker: each has its own memory, and both share the D1 database and the Durable Object. */
export type Isolate = 'ISOLATE_1' | 'ISOLATE_2';

export interface JsonRpcAnswer {
  result?: Record<string, unknown> & { structuredContent?: { matched: number | null } };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export interface Delivery {
  path: string;
  webhookId: string | null;
  orderId: string;
}

/** The names of the tools in the manifest that the build wrote beside the Worker. */
export async function toolsOfManifest(): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(FIXTURE_DIR, 'dist', 'cloudflare', 'frontmcp.manifest.json')));
  return manifest.tools.map((tool: { name: string }) => tool.name);
}

/** Build the fixture with the CLI and bundle it as `wrangler deploy` does; returns the bundle's folder. */
export async function bundleEventsWorker(): Promise<string> {
  const env = { ...process.env, FRONTMCP_LOG_LEVEL: 'error', WRANGLER_SEND_METRICS: 'false', CI: '1' };
  const committedWranglerToml = await readFile(WRANGLER_TOML);
  const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-events-worker-'));
  try {
    await runCmd('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare', '--strict-lint'], {
      cwd: FIXTURE_DIR,
      env,
    });
    await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], { cwd: FIXTURE_DIR, env });
  } finally {
    await writeFile(WRANGLER_TOML, committedWranglerToml);
  }
  return bundleDir;
}

/** The identity provider whose tokens the Worker takes, and the webhook receiver it reaches, both in this process. */
export class OutsideWorld {
  readonly deliveries: Delivery[] = [];
  /** How the receiver answers a delivery. */
  answerDelivery: (delivery: Delivery) => Promise<Response> = async () => new Response(null, { status: 200 });

  private constructor(
    readonly jwks: object,
    readonly sign: (subject: string, tenant: string) => Promise<string>,
  ) {}

  static async create(): Promise<OutsideWorld> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const key = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    return new OutsideWorld({ keys: [key] }, (subject, tenant) =>
      new SignJWT({ org_id: tenant })
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(PROVIDER)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey),
    );
  }

  readonly answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.host !== CALLBACK_HOST || request.method !== 'POST') return new Response(null, { status: 404 });
    const body = (await request.json()) as { type?: string; challenge?: string; data?: { orderId: string } };
    if (body.type === 'verification') return Response.json({ challenge: body.challenge });
    const webhookId = request.headers.get('webhook-id');
    const delivery = { path: url.pathname, webhookId, orderId: String(body.data?.orderId) };
    this.deliveries.push(delivery);
    return this.answerDelivery(delivery);
  };
}

/** The bundled fixture in workerd as two isolates, whose stores are kept in a folder that a restart opens again. */
export class EventsWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: () => Promise<Miniflare>,
    private readonly stateDir: string,
    private readonly runtimeLog: string[],
  ) {}

  static async start(bundleDir: string, store: EventsStore, outside: OutsideWorld): Promise<EventsWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-events-state-'));
    const runtimeLog: string[] = [];
    const isolate = (name: Isolate, scriptName?: Isolate) => ({
      ...COMPATIBILITY,
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'index.js') }],
      d1Databases: { FRONTMCP_DB: 'events-e2e' },
      durableObjects: { FRONTMCP_STORE: { className: 'FrontMcpStore', scriptName, useSQLite: true } },
      bindings: {
        EVENTS_STORE: store,
        MCP_EVENTS_SECRET: 'cf-events-e2e-secret-0123456789abcdef',
        PROVIDER_JWKS: JSON.stringify(outside.jwks),
      },
      outboundService: outside.answer as never,
    });
    const open = async () => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({
          workers: [
            isolate('ISOLATE_1'),
            isolate('ISOLATE_2', 'ISOLATE_1'),
            {
              ...COMPATIBILITY,
              name: 'ENDING_CALLER',
              modules: true,
              script: ENDING_CALLER,
              serviceBindings: { ISOLATE_1: 'ISOLATE_1', ISOLATE_2: 'ISOLATE_2' },
            },
          ],
          handleStructuredLogs: ({ message }) => runtimeLog.push(`${message}\n`),
        }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new EventsWorker(await open(), open, stateDir, runtimeLog);
  }

  /** What the Worker printed, for a failing test's message. */
  get log(): string {
    return this.runtimeLog.join('');
  }

  /** Stop both isolates, whatever they run, and start two with empty memory on the same stores. */
  async restart(): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open();
  }

  async request(isolate: Isolate, token: string, method: string, params: object): Promise<JsonRpcAnswer> {
    const body = await this.send(isolate, token, method, params);
    const data = body.split('\n').find((line) => line.startsWith('data:'));
    return JSON.parse(data ? data.slice('data:'.length) : body) as JsonRpcAnswer;
  }

  /** Call the Worker as its Cron Trigger does; answers how the platform counts the call. */
  async tick(isolate: Isolate): Promise<string> {
    const worker = await this.miniflare.getWorker(isolate);
    return (await worker.scheduled({ cron: '* * * * *' })).outcome;
  }

  /** Send a request whose caller is gone after `endsAfterMs`: the platform ends it there. */
  async requestThatEnds(isolate: Isolate, token: string, method: string, params: object, endsAfterMs: number) {
    await this.send('ENDING_CALLER', token, method, params, {
      'x-isolate': isolate,
      'x-ends-after': String(endsAfterMs),
    });
  }

  private async send(
    workerName: string,
    token: string,
    method: string,
    params: object,
    extraHeaders: Record<string, string> = {},
  ): Promise<string> {
    const worker = await this.miniflare.getWorker(workerName);
    const response = await worker.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': '2025-06-18',
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return response.text();
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}
