/**
 * E2E: tool approvals belong to the user's issuer and subject. On a server that trusts two issuers, the user of the
 * partner issuer with the same `sub` as a user of the first issuer does not get that user's approvals.
 */
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.approval-e2e.test';
const PARTNER_ISSUER = 'https://partner.approval-e2e.test';
const SUBJECT = '1001';

interface CallAnswer {
  result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  error?: { message: string };
}

/** One MCP 2026-07-28 `tools/call`, without a session, signed in with `token`. */
async function callTool(server: TestServer, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await fetch(server.info.baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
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
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'approval-issuers-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text) as CallAnswer;
}

/** A call that ran: a result, no JSON-RPC error, and no tool error. */
function expectRan(answer: CallAnswer): void {
  expect(answer.error).toBeUndefined();
  expect(answer.result).toBeDefined();
  expect(answer.result?.isError).toBeFalsy();
}

function textOf(answer: CallAnswer): string {
  return (answer.result?.content ?? []).map((part) => part.text ?? '').join('\n') + (answer.error?.message ?? '');
}

describe('Approval with two trusted issuers E2E', () => {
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
      command: 'npx tsx apps/e2e/demo-e2e-approval/src/main-issuers.ts',
      project: 'demo-e2e-approval',
      env: {
        APPROVAL_E2E_ISSUER: ISSUER,
        APPROVAL_E2E_PARTNER_ISSUER: PARTNER_ISSUER,
        APPROVAL_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('an "always allow" of the first issuer’s user does not let the partner issuer’s user skip approval', async () => {
    const own = await signIn(ISSUER);
    const partner = await signIn(PARTNER_ISSUER);

    expectRan(await callTool(server, own, 'always-allow-deploy'));

    const ownDeploy = await callTool(server, own, 'deploy-service', { service: 'billing' });
    expectRan(ownDeploy);
    expect(textOf(ownDeploy)).toContain('billing');

    const partnerDeploy = await callTool(server, partner, 'deploy-service', { service: 'search' });
    expect(partnerDeploy.result?.isError).toBe(true);
    expect(textOf(partnerDeploy)).toContain('requires approval to execute');

    const log = await callTool(server, own, 'deployment-log');
    expect(textOf(log)).not.toContain('search');
  });

  it('a session approval of the partner issuer’s user does not reach the first issuer’s user', async () => {
    const own = await signIn(ISSUER);
    const partner = await signIn(PARTNER_ISSUER);

    expectRan(await callTool(server, partner, 'approve-rotate-keys'));

    const ownRotate = await callTool(server, own, 'rotate-keys', {});
    expect(ownRotate.result?.isError).toBe(true);
    expect(textOf(ownRotate)).toContain('requires approval to execute');

    expectRan(await callTool(server, partner, 'rotate-keys', {}));
  });
});
