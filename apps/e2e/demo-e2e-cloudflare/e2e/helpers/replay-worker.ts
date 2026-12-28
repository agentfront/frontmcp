import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { DpopKey } from '@frontmcp/auth';
import { bytesToHex, hmacSha256, mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FIXTURE_DIR = resolve(__dirname, '../../fixture-replay');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const STORE_CLASS = 'FrontMcpStore';
const PROTOCOL_20260728 = '2026-07-28';
const MCP_URL = 'http://localhost/mcp';
const PUBLISH_SECRET = 'publish-secret-of-the-replay-fixture';
const VAULT_SECRET = 'vault-secret-of-the-replay-fixture';
const INVOICE = { id: 'f1', name: 'invoice.txt', mimeType: 'text/plain', size: 11 };
const encoder = new TextEncoder();

export type ReplayStoreType = 'cloudflare-d1' | 'cloudflare-durable-object';

/** One isolate of the Worker: each has its own memory, and both share the D1 database and the Durable Object. */
export const ISOLATES = ['isolate-1', 'isolate-2'] as const;
export type Isolate = (typeof ISOLATES)[number];

/** A request made once, which can be sent to either isolate as often as a test wants. */
export interface PreparedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The replay fixture, bundled by `wrangler deploy --dry-run` as it would be deployed; returns the bundle's folder. */
export async function bundleReplayWorker(): Promise<string> {
  const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-replay-worker-'));
  await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
  });
  return bundleDir;
}

/** The bundled fixture in workerd as two isolates, whose stores are kept in a folder that a restart opens again. */
export class ReplayWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: () => Promise<Miniflare>,
    private readonly stateDir: string,
    private readonly issuerKey: CryptoKey,
    private readonly dpopKey: DpopKey,
  ) {}

  static async start(bundleDir: string, storeType: ReplayStoreType): Promise<ReplayWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-replay-state-'));
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: 'idp', alg: 'ES256' };
    const isolate = (name: Isolate, scriptName?: Isolate) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { FRONTMCP_DB: 'replay-e2e' },
      durableObjects: { FRONTMCP_STORE: { className: STORE_CLASS, scriptName, useSQLite: true } },
      bindings: { STORE_TYPE: storeType, ISSUER_JWKS: { keys: [{ ...publicJwk }] }, PUBLISH_SECRET, VAULT_SECRET },
    });
    const open = async () => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({ workers: [isolate('isolate-1'), isolate('isolate-2', 'isolate-1')] }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new ReplayWorker(await open(), open, stateDir, privateKey, await DpopKey.generate());
  }

  /** Stop both isolates and start two with empty memory on the same stores. */
  async restart(): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open();
  }

  /** A `tools/call` with a token bound to a key, and a new proof by that key. */
  async toolCall(params: { name: string; [param: string]: unknown } = { name: 'whoami' }): Promise<PreparedRequest> {
    const token = await new SignJWT({ cnf: { jkt: this.dpopKey.thumbprint } })
      .setProtectedHeader({ alg: 'ES256', kid: 'idp' })
      .setIssuer('https://idp.example.com')
      .setSubject('ada')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(this.issuerKey);
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728,
      'io.modelcontextprotocol/clientCapabilities': {
        extensions: { 'io.modelcontextprotocol/files': { upload: {} } },
      },
    };
    return {
      url: MCP_URL,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `DPoP ${token}`,
        dpop: await this.dpopKey.proof('POST', MCP_URL, { accessToken: token }),
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': 'tools/call',
        'mcp-name': params.name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { arguments: {}, ...params, _meta },
      }),
    };
  }

  /** The retries of one upload, each with a proof of its own. */
  async uploadRetries(count: number): Promise<PreparedRequest[]> {
    const call = { name: 'pay_invoice', arguments: { file: INVOICE } };
    const { body } = await this.send(await this.toolCall(call), 'isolate-1');
    const { result } = JSON.parse(body) as { result: { requestState: string } };
    const { requestState } = result;
    return Promise.all(Array.from({ length: count }, () => this.toolCall({ ...call, requestState })));
  }

  /** A signed request to the events publish endpoint. */
  signedPublish(orderId: string): PreparedRequest {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ name: 'order.created', data: { orderId } });
    const signature = bytesToHex(hmacSha256(encoder.encode(PUBLISH_SECRET), encoder.encode(`${timestamp}.${body}`)));
    return {
      url: 'http://localhost/events/publish',
      headers: {
        'content-type': 'application/json',
        'x-frontmcp-timestamp': timestamp,
        'x-frontmcp-signature': `v1=${signature}`,
      },
      body,
    };
  }

  async send({ url, headers, body }: PreparedRequest, isolate: Isolate): Promise<{ status: number; body: string }> {
    const worker = await this.miniflare.getWorker(isolate);
    const response = await worker.fetch(url, { method: 'POST', headers, body });
    return { status: response.status, body: await response.text() };
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}
