/**
 * E2E: with `auth.tenant`, tool approvals belong to the user's tenant too. The same user (same issuer and `sub`)
 * signed in under another tenant does not get the approvals granted under the first.
 */
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.approval-e2e.test';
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
          'io.modelcontextprotocol/clientInfo': { name: 'approval-tenants-e2e', version: '1.0.0' },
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

function expectRan(answer: CallAnswer): void {
  expect(answer.error).toBeUndefined();
  expect(answer.result?.isError).toBeFalsy();
}

function textOf(answer: CallAnswer): string {
  return (answer.result?.content ?? []).map((part) => part.text ?? '').join('\n') + (answer.error?.message ?? '');
}

describe('Approval with auth.tenant E2E', () => {
  let server: TestServer;
  let signIn: (tenant: string) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (tenant) =>
      new SignJWT({ org_id: tenant })
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(ISSUER)
        .setSubject(SUBJECT)
        .setIssuedAt()
        .setExpirationTime('30m')
        .sign(privateKey);
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-approval/src/main-issuers.ts',
      project: 'demo-e2e-approval',
      env: {
        APPROVAL_E2E_ISSUER: ISSUER,
        APPROVAL_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
        APPROVAL_E2E_TENANT_CLAIM: 'org_id',
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('an "always allow" in one tenant does not let the same user skip approval in another', async () => {
    const acme = await signIn('acme');
    const globex = await signIn('globex');

    expectRan(await callTool(server, acme, 'always-allow-deploy'));
    expectRan(await callTool(server, acme, 'deploy-service', { service: 'billing' }));

    const other = await callTool(server, globex, 'deploy-service', { service: 'search' });
    expect(other.result?.isError).toBe(true);
    expect(textOf(other)).toContain('requires approval to execute');
  });

  it('an approval without a session in one tenant does not reach the same user in another', async () => {
    const acme = await signIn('acme');
    const globex = await signIn('globex');

    expectRan(await callTool(server, globex, 'approve-rotate-keys'));

    const other = await callTool(server, acme, 'rotate-keys', {});
    expect(other.result?.isError).toBe(true);
    expect(textOf(other)).toContain('requires approval to execute');

    expectRan(await callTool(server, globex, 'rotate-keys', {}));
  });
});
