// keep and recall without sessions (MCP 2026-07-28) on a server that trusts two issuers, for one subject at each.
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.codecall-e2e.test';
const PARTNER_ISSUER = 'https://partner.codecall-e2e.test';
const SERVER = 'npx tsx apps/e2e/demo-e2e-codecall/src/main-issuers.ts';
const SUBJECT = '1001';

interface ExecuteAnswer {
  result?: { structuredContent?: { status?: string; result?: unknown; kept?: string[] } };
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
          'io.modelcontextprotocol/clientInfo': { name: 'codecall-issuers-e2e', version: '1.0.0' },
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

const KEEP = "await keep('statement', 'kept by the caller of the first issuer');\nreturn 'kept';";
const RECALL =
  "const statement = await recall('statement');\nreturn statement === undefined ? 'not found' : statement;";

describe('CodeCall keep and recall with two trusted issuers E2E', () => {
  let server: TestServer;
  let signIn: (issuer: string) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (issuer) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(issuer)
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
        MCP_CODECALL_SECRET: 'codecall-issuers-e2e-store',
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('kept values are found only by the same issuer’s caller', async () => {
    const own = await signIn(ISSUER);
    const partner = await signIn(PARTNER_ISSUER);

    expect((await execute(server, own, KEEP)).result?.structuredContent).toMatchObject({
      status: 'ok',
      kept: ['statement'],
    });

    expect((await execute(server, own, RECALL)).result?.structuredContent).toMatchObject({
      status: 'ok',
      result: 'kept by the caller of the first issuer',
    });
    expect((await execute(server, partner, RECALL)).result?.structuredContent).toMatchObject({
      status: 'ok',
      result: 'not found',
    });
  });

  it('the caller of the other issuer keeps its own value under the same name', async () => {
    const own = await signIn(ISSUER);
    const partner = await signIn(PARTNER_ISSUER);

    await execute(server, partner, "await keep('note', 'of the partner issuer');\nreturn 'kept';");
    await execute(server, own, "await keep('note', 'of the first issuer');\nreturn 'kept';");

    const recallNote = "return await recall('note');";
    expect((await execute(server, partner, recallNote)).result?.structuredContent?.result).toBe(
      'of the partner issuer',
    );
    expect((await execute(server, own, recallNote)).result?.structuredContent?.result).toBe('of the first issuer');
  });
});
