// CodeCall budgets for a user that `claimsMapping.userId` names, signed in with a token of another `sub` each time.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.codecall-e2e.test';
const PARTNER_ISSUER = 'https://partner.codecall-e2e.test';
const SERVER = 'npx tsx apps/e2e/demo-e2e-codecall/src/main-issuers.ts';
const USER_ID = 'user-7';
const BUDGET_LIMIT = 5;

interface ExecuteAnswer {
  result?: { structuredContent?: { status?: string; result?: unknown; findings?: Array<{ rule?: string }> } };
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
          'io.modelcontextprotocol/clientInfo': { name: 'codecall-mapped-user-e2e', version: '1.0.0' },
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

const ONE_CALL = "const { count } = await callTool('users-list', {});\nreturn count;";
const USE_THE_BUDGET = `${"await callTool('users-list', {});\n".repeat(BUDGET_LIMIT)}return 'used';`;

describe('CodeCall budgets for a user named by claimsMapping.userId E2E', () => {
  let server: TestServer;
  let dir: string;
  let signIn: (issuer: string, tokenSubject: string) => Promise<string>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codecall-mapped-user-'));
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (issuer, tokenSubject) =>
      new SignJWT({ uid: USER_ID })
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(issuer)
        .setSubject(tokenSubject)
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
        CODECALL_E2E_SQLITE: join(dir, 'codecall.sqlite'),
        CODECALL_E2E_USER_ID_CLAIM: 'uid',
        MCP_CODECALL_SECRET: 'codecall-mapped-user-e2e-store',
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('counts the calls of every token of the user in one budget', async () => {
    const firstDevice = await signIn(ISSUER, 'device-a');
    const secondDevice = await signIn(ISSUER, 'device-b');

    expect((await execute(server, firstDevice, USE_THE_BUDGET)).result?.structuredContent).toMatchObject({
      status: 'ok',
      result: 'used',
    });

    expect((await execute(server, secondDevice, ONE_CALL)).result?.structuredContent).toMatchObject({
      status: 'denied',
      findings: [{ rule: 'budget-exceeded' }],
    });
  });

  it('counts the same user id of the other issuer in a budget of its own', async () => {
    const partnerDevice = await signIn(PARTNER_ISSUER, 'device-a');

    expect((await execute(server, partnerDevice, ONE_CALL)).result?.structuredContent).toMatchObject({
      status: 'ok',
      result: expect.any(Number),
    });
  });
});
