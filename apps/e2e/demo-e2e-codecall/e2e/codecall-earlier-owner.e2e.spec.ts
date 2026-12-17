// What a subject kept, and the budget it used, before callers were named with their issuer, on a server whose CodeCall
// state is in SQLite: the caller whose name is now that subject's string gets none of it.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';
import {
  base64urlEncode,
  bytesToHex,
  createStorage,
  encryptAndSerialize,
  hkdfSha256,
  hmacSha256,
  sha256Hex,
} from '@frontmcp/utils';

const ISSUER = 'https://auth.codecall-e2e.test';
const PARTNER_ISSUER = 'https://partner.codecall-e2e.test';
const SERVER = 'npx tsx apps/e2e/demo-e2e-codecall/src/main-issuers.ts';
const SECRET = 'codecall-earlier-owner-e2e-store';
/** Signs in as the server's own issuer's user 1001, whom CodeCall names `principal:1001`. */
const SUBJECT = '1001';
/** The subject of a user who signed in before the upgrade: the same string as user 1001's name now. */
const EARLIER_SUBJECT = 'principal:1001';

const encoder = new TextEncoder();

interface ExecuteAnswer {
  result?: { structuredContent?: { status?: string; result?: unknown; error?: unknown } };
  error?: { message: string };
}

/** One 2026-07-28 `codecall.execute` of `script`, signed in with `token`. */
async function execute(server: TestServer, token: string, script: string): Promise<ExecuteAnswer> {
  const response = await fetch(server.info.baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'codecall.execute',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'codecall.execute',
        arguments: { script },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'codecall-earlier-owner-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text) as ExecuteAnswer;
}

/** The handle CodeCall keeps the value of `name` under, sealed with the server secret. */
function keptHandleOf(name: string): string {
  const hex = bytesToHex(hmacSha256(encoder.encode(SECRET), encoder.encode(`codecall-kept:${name}`)));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The storage and AES keys of a value kept for a caller without a session, as every value was kept before. */
function earlierKeyOf(purpose: 'id' | 'key', handle: string, caller: string): Uint8Array {
  const info = encoder.encode(JSON.stringify([purpose, null, caller]));
  return hkdfSha256(encoder.encode(handle), encoder.encode('frontmcp-result-handles-v1'), info, 32);
}

/** Writes, as CodeCall wrote them before, a value `EARLIER_SUBJECT` kept and the 5 tool calls it used this hour. */
async function seedEarlierState(path: string): Promise<void> {
  const root = await createStorage({ type: 'sqlite', sqlite: { path } });
  const handle = keptHandleOf('statement');
  const kept = { kept: { value: 'kept by the earlier subject' }, bytes: 30, window: 0, slot: 'earlier-slot' };
  const encrypted = encryptAndSerialize(
    { answer: kept, savedAt: Date.now() },
    earlierKeyOf('key', handle, EARLIER_SUBJECT),
  );
  await root
    .namespace('codecall-kept')
    .set(base64urlEncode(earlierKeyOf('id', handle, EARLIER_SUBJECT)), encrypted, { ttlSeconds: 60 });
  const windowStart = Math.floor(Date.now() / 1000 / 3600) * 3600;
  await root.namespace('codecall-budgets').set(`calls:${sha256Hex(`subject:${EARLIER_SUBJECT}`)}:${windowStart}`, '5');
  await root.disconnect();
}

describe('CodeCall state kept before callers were named with their issuer E2E', () => {
  let server: TestServer;
  let dir: string;
  let token: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codecall-earlier-owner-'));
    const sqlitePath = join(dir, 'codecall.sqlite');
    await seedEarlierState(sqlitePath);
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
      .setIssuer(ISSUER)
      .setSubject(SUBJECT)
      .setIssuedAt()
      .setExpirationTime('30m')
      .sign(privateKey);
    server = await TestServer.start({
      command: SERVER,
      project: 'demo-e2e-codecall',
      env: {
        CODECALL_E2E_ISSUER: ISSUER,
        CODECALL_E2E_PARTNER_ISSUER: PARTNER_ISSUER,
        CODECALL_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
        CODECALL_E2E_SQLITE: sqlitePath,
        MCP_CODECALL_SECRET: SECRET,
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('a caller does not recall the value a subject of the same string kept before', async () => {
    const answer = await execute(
      server,
      token,
      "const statement = await recall('statement');\nreturn statement === undefined ? 'not found' : statement;",
    );

    expect(answer.result?.structuredContent).toMatchObject({ status: 'ok', result: 'not found' });
  });

  it('a caller’s tool calls are not counted in the budget a subject of the same string used before', async () => {
    const answer = await execute(server, token, "const { count } = await callTool('users-list', {});\nreturn count;");

    expect(answer.result?.structuredContent).toMatchObject({ status: 'ok', result: expect.any(Number) });
  });
});
