/**
 * DPoP proofs at several instances of one server, as the isolates of a Worker are: a proof accepted by one is refused
 * by every other, a request is refused with 503 while the store does not answer, and a refused proof is not stored.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { dpopAccessTokenHash, DpopKey } from '@frontmcp/auth';
import {
  mkdtemp,
  resetRuntimeContext,
  rm,
  setWorkerBindings,
  type CloudflareD1Database,
  type CloudflareDurableObjectNamespace,
} from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

const HOST = 'desk.example.com';
const MCP_URL = `http://${HOST}/`;
const STORES = ['cloudflare-d1', 'cloudflare-durable-object'];

let calls = 0;

@Tool({ name: 'count', inputSchema: {} })
class CountTool extends ToolContext {
  async execute() {
    calls += 1;
    return { calls };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CountTool] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let bindings: Record<string, unknown>;
let issuer: TestJwtIssuer;
let key: DpopKey;
let token: string;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
  key = await DpopKey.generate();
  token = await issuer.sign({ cnf: { jkt: key.thumbprint } }, 'ada');
});

beforeEach(() => {
  calls = 0;
  bindings = createTestWorkerBindings();
  setWorkerBindings(bindings);
});

afterEach(async () => {
  await disposeServers(servers);
  setWorkerBindings({});
});

async function startInstance(options: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
      dpop: {},
    },
    ...options,
  } as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

const inStore = (type: string) => ({ idempotency: { store: { type } } });

const proofFor = () => key.proof('POST', MCP_URL, { accessToken: token });

const callWith = (server: TestFetchServer, dpop: string, headers: Record<string, string> = {}) =>
  rpc20260728(
    server.handler,
    'tools/call',
    { name: 'count', arguments: {} },
    { headers: { host: HOST, authorization: `DPoP ${token}`, dpop, ...headers } },
  );

describe.each(STORES)('two instances that name %s in idempotency.store', (type) => {
  it('serve one of the requests that bring one proof to both at the same moment', async () => {
    const instances = [await startInstance(inStore(type)), await startInstance(inStore(type))];

    for (let round = 1; round <= 5; round++) {
      const proof = await proofFor();
      const answers = await Promise.all([...instances, ...instances].map((server) => callWith(server, proof)));

      expect(answers.map(({ status }) => status).sort()).toEqual([200, 401, 401, 401]);
      expect(calls).toBe(round);
    }
  });

  it('refuse with 503 and a code while the store does not answer, and serve a new proof after that', async () => {
    const instance = await startInstance(inStore(type));
    let isDown = true;
    const database = bindings['FRONTMCP_DB'] as CloudflareD1Database;
    const namespace = bindings['FRONTMCP_STORE'] as CloudflareDurableObjectNamespace;
    const failing = () => Promise.reject(new Error('db-7.internal does not answer'));
    setWorkerBindings({
      FRONTMCP_DB: { ...database, prepare: (sql: string) => (isDown ? { bind: failing } : database.prepare(sql)) },
      FRONTMCP_STORE: { ...namespace, get: (id: unknown) => (isDown ? { fetch: failing } : namespace.get(id)) },
    });

    const refused = await callWith(instance, await proofFor());

    expect(refused.status).toBe(503);
    expect(refused.message.error).toMatchObject({ data: { code: 'DPOP_PROOF_NOT_CHECKED' } });
    expect(JSON.stringify(refused.message)).not.toContain('db-7.internal');
    expect(calls).toBe(0);
    isDown = false;
    expect((await callWith(instance, await proofFor())).status).toBe(200);
  });

  it('do not start without the binding', async () => {
    setWorkerBindings({});

    await expect(startInstance(inStore(type))).rejects.toThrow(/the Worker has no binding "FRONTMCP_(DB|STORE)"/);
    await expect(startInstance({ jobs: { enabled: false, store: { type } } })).rejects.toThrow(
      /jobs\.store\.type is '.+', but the Worker has no binding "FRONTMCP_(DB|STORE)"/,
    );
  });
});

/** The rows the claims of proofs left in the Worker's D1 database. */
async function proofRows(): Promise<string[]> {
  const database = bindings['FRONTMCP_DB'] as CloudflareD1Database;
  const { results } = await database.prepare('SELECT key FROM frontmcp_kv').all<{ key: string }>();
  return results.map((row) => row.key).filter((row) => row.includes(':dpop:'));
}

it('stores nothing for a proof it refuses', async () => {
  const instance = await startInstance(inStore('cloudflare-d1'));
  const other = await generateKeyPair('ES256');
  const otherKey = await DpopKey.generate();
  const signedByOther = async (claims: Record<string, unknown>) =>
    new SignJWT({ jti: 'proof-1', htm: 'POST', htu: MCP_URL, ath: dpopAccessTokenHash(token), ...claims })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: key.publicJwk })
      .setIssuedAt()
      .sign(other.privateKey);
  expect(await exportJWK(other.publicKey)).not.toEqual(key.publicJwk);

  const refusedProofs = [
    await signedByOther({}),
    await otherKey.proof('POST', MCP_URL, { accessToken: token }),
    await key.proof('GET', MCP_URL, { accessToken: token }),
    await key.proof('POST', `${MCP_URL}elsewhere`, { accessToken: token }),
    await key.proof('POST', MCP_URL, { accessToken: 'another-token' }),
    await key.proof('POST', MCP_URL),
  ];
  for (const proof of refusedProofs) expect((await callWith(instance, proof)).status).toBe(401);

  expect(await proofRows()).toEqual([]);
  expect((await callWith(instance, await proofFor())).status).toBe(200);
  expect(await proofRows()).toHaveLength(1);
});

it('refuses a used proof however the address of the request is written', async () => {
  const instance = await startInstance(inStore('cloudflare-d1'));
  const statusAt = async (address: string, dpop: string) => {
    const headers = {
      host: new URL(address).host,
      authorization: `DPoP ${token}`,
      dpop,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/list',
    };
    const params = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params });
    return (await instance.handler(new Request(address, { method: 'POST', headers, body }))).status;
  };
  const usedProof = await proofFor();
  expect((await callWith(instance, usedProof)).status).toBe(200);
  const addresses = [HOST, HOST.toUpperCase(), `${HOST}:80`].flatMap((host) =>
    ['/', '/?page=2', '/#top', '/.', '/%2e', '//', '/%2F'].map((path) => `http://${host}${path}`),
  );

  const accepted: string[] = [];
  for (const address of addresses) {
    if ((await statusAt(address, await proofFor())) === 200) accepted.push(address);
  }
  for (const address of accepted) {
    expect({ address, status: await statusAt(address, usedProof) }).toEqual({ address, status: 401 });
  }

  expect(accepted).toEqual(expect.arrayContaining([MCP_URL, `${MCP_URL}?page=2`, `http://${HOST}:80/`]));
  expect(await statusAt(`${MCP_URL}/`, await proofFor())).toBe(401);
});

describe('without a Worker', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp('/tmp/frontmcp-dpop-');
  });

  afterEach(async () => {
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    resetRuntimeContext();
    await rm(directory, { recursive: true, force: true });
  });

  it('two processes on one SQLite file accept a proof once', async () => {
    const sqlite = { path: `${directory}/desk.sqlite` };
    const [first, second] = [await startInstance({ sqlite }), await startInstance({ sqlite })];
    const proof = await proofFor();

    expect((await callWith(first, proof)).status).toBe(200);
    expect((await callWith(second, proof)).status).toBe(401);
  });

  it('a server without a store its instances share starts, and says so in its log', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const server = await startInstance({ logging: { level: LogLevel.Warn } });

      const warnings = warn.mock.calls.map((values) => values.join(' ')).filter((line) => line.includes('DPoP proofs'));
      expect(warnings).toEqual([expect.stringContaining("idempotency: { store: { type: 'cloudflare-d1' } }")]);
      expect((await callWith(server, await proofFor())).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });
});
