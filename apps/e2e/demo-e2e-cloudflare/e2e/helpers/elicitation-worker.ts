import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, readFile, rm, runCmd, writeFile } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FIXTURE_DIR = resolve(__dirname, '../../fixture-elicitation');
const WRANGLER_TOML = join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PROVIDER = 'https://idp.example.com';
const SESSION_CLASS = 'FrontMcpSession';
const STORE_CLASS = 'FrontMcpStore';
const REPLICAS = ['replica-1', 'replica-2'] as const;
const REPLICA_HEADER = 'x-e2e-replica';

/** Stands for Cloudflare's edge: it hands a request to the replica the test names, with the address of a public client. */
const EDGE_SCRIPT = `export default {
  fetch(request, env) {
    const headers = new Headers(request.headers);
    const replica = env[headers.get('${REPLICA_HEADER}')];
    headers.delete('${REPLICA_HEADER}');
    headers.set('host', new URL(request.url).host);
    headers.set('cf-connecting-ip', '203.0.113.7');
    return replica.fetch(new Request(request, { headers }));
  },
};`;

/** A public host name, as a deployed Worker is reached under. */
export const PUBLIC_ORIGIN = 'https://desk.example.com';

export type Replica = (typeof REPLICAS)[number];

export interface WorkerSettings {
  /** The store of the persistent questions. @default 'cloudflare-d1' */
  store?: 'cloudflare-d1' | 'cloudflare-durable-object';
  /** `false` deploys the Worker without its D1 binding. */
  hasDatabase?: boolean;
}

export interface RpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
    resultType?: string;
    inputRequests?: Record<string, unknown>;
    requestState?: string;
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

/** Reads the JSON-RPC messages of an event stream one by one. */
export function messagesOf(response: Response): () => Promise<RpcMessage | undefined> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let received = '';
  return async () => {
    for (;;) {
      const end = received.indexOf('\n\n');
      if (end >= 0) {
        const event = received.slice(0, end);
        received = received.slice(end + 2);
        const data = event.split('\n').find((line) => line.startsWith('data:'));
        if (data) return JSON.parse(data.slice('data:'.length)) as RpcMessage;
        continue;
      }
      const { done, value } = await reader.read();
      if (done) return undefined;
      received += decoder.decode(value, { stream: true });
    }
  };
}

/**
 * The elicitation fixture, built with `frontmcp build --target cloudflare`, bundled by `wrangler deploy --dry-run` as it
 * would be deployed, and run in workerd as two replicas: two isolates with memory of their own that share the D1
 * database and the Durable Objects, as the isolates of a deployed Worker do.
 */
export class ElicitationWorker {
  private miniflare?: Miniflare;
  private readonly runtimeLog: string[] = [];

  private constructor(
    private readonly bundleDir: string,
    private readonly dataDir: string,
    private readonly jwks: string,
    /** A token of the identity provider for a user of a tenant. */
    readonly sign: (subject: string, tenant?: string) => Promise<string>,
  ) {}

  static async start(): Promise<ElicitationWorker> {
    const wranglerToml = await readFile(WRANGLER_TOML);
    const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-elicitation-worker-'));
    try {
      await rm(join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
      await runCmd('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
        cwd: FIXTURE_DIR,
        env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      });
      await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
        cwd: FIXTURE_DIR,
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
      });
    } finally {
      await writeFile(WRANGLER_TOML, wranglerToml);
    }

    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    const sign = (subject: string, tenant = 'acme') =>
      new SignJWT({ org_id: tenant })
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(PROVIDER)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
    const dataDir = await mkdtemp(join(tmpdir(), 'frontmcp-elicitation-data-'));
    const worker = new ElicitationWorker(bundleDir, dataDir, JSON.stringify({ keys: [jwk] }), sign);
    await worker.boot();
    return worker;
  }

  /** Starts fresh isolates on the stored data, as a new deployment does. */
  async boot({ store = 'cloudflare-d1', hasDatabase = true }: WorkerSettings = {}): Promise<void> {
    await this.miniflare?.dispose();
    const durableObject = (className: string, name: Replica) => ({
      className,
      useSQLite: true,
      ...(name === REPLICAS[0] ? {} : { scriptName: REPLICAS[0] }),
    });
    const replica = (name: Replica) => ({
      name,
      modulesRoot: this.bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(this.bundleDir, 'index.js') }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
      d1Databases: hasDatabase ? { FRONTMCP_DB: 'questions' } : {},
      durableObjects: {
        FRONTMCP_SESSIONS: durableObject(SESSION_CLASS, name),
        FRONTMCP_STORE: durableObject(STORE_CLASS, name),
      },
      bindings: {
        NODE_ENV: 'production',
        MCP_SESSION_SECRET: 'elicitation-e2e-session-secret-0123456789',
        FIXTURE_JWKS: this.jwks,
        FIXTURE_STORE: store,
      },
    });
    this.miniflare = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: 'edge',
            modules: true,
            script: EDGE_SCRIPT,
            compatibilityDate: '2024-11-11',
            serviceBindings: Object.fromEntries(REPLICAS.map((name) => [name, name])),
          },
          ...REPLICAS.map(replica),
        ],
        resourcePersistencePath: this.dataDir,
        handleStructuredLogs: ({ message }) => this.runtimeLog.push(`${message}\n`),
      } as unknown as Parameters<typeof convertV4MiniflareOptions>[0]),
    );
    await this.miniflare.ready;
  }

  /** What the Worker printed, for a failing test's message. */
  get log(): string {
    return this.runtimeLog.join('');
  }

  async fetch(replica: Replica, path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.miniflare) throw new Error('the Worker is stopped');
    const headers = { ...(init.headers as Record<string, string>), [REPLICA_HEADER]: replica };
    const request = { ...init, headers } as Parameters<Miniflare['dispatchFetch']>[1];
    return (await this.miniflare.dispatchFetch(`${PUBLIC_ORIGIN}${path}`, request)) as unknown as Response;
  }

  /** Signs a browser in at `replica` with a one-time code; the cookie it gets. */
  async signIn(replica: Replica, code: unknown): Promise<string> {
    const response = await this.fetch(replica, '/_frontmcp/people/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC_ORIGIN },
      body: `code=${String(code)}`,
    });
    if (response.status !== 200) throw new Error(`sign-in answered ${response.status}: ${await response.text()}`);
    return (response.headers.get('set-cookie') ?? '').split(';')[0];
  }

  async stop(): Promise<void> {
    await this.miniflare?.dispose();
    await rm(this.bundleDir, { recursive: true, force: true });
    await rm(this.dataDir, { recursive: true, force: true });
  }
}
