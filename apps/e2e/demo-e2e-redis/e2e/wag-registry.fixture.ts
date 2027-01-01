/**
 * What the WAG registry e2e specs share: the server command, person tokens signed with JWT_SECRET, grants signed by a
 * platform key, and calls to the token endpoint, /mcp and the registry tool.
 */
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { McpTestClient, TestServer } from '@frontmcp/testing';

export const SERVER = 'npx tsx apps/e2e/demo-e2e-redis/src/main.wag-registry.ts';
export const PUBLIC_URL = 'https://mcp.wag-registry.example.test';
export const WIP = 'https://wip.wag-registry.example.test';
/** The server's `info.name`, which the tokens it issues carry. */
const SERVER_NAME = 'Demo E2E WAG Registry';
export const JWT_SECRET = 'wag-registry-e2e-secret-of-at-least-32-bytes';

export interface PlatformKey {
  privateKey: CryptoKey;
  jwk: JWK;
}

export async function platformKey(kid = 'k1'): Promise<PlatformKey> {
  const pair = await generateKeyPair('ES256');
  return { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid, alg: 'ES256' } };
}

export function startServer(env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: SERVER,
    project: 'demo-e2e-redis',
    env: { FRONTMCP_PUBLIC_URL: PUBLIC_URL, JWT_SECRET, ...env },
    startupTimeout: 60000,
  });
}

/** A token this server issued to a person who signed in, with roles and a tenant (`org`), signed with `secret`. */
export function personToken(sub: string, claims: Record<string, unknown> = {}, secret = JWT_SECRET): Promise<string> {
  return new SignJWT({ sub, email: `${sub}@example.test`, frontmcp_server: SERVER_NAME, ...claims })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(PUBLIC_URL)
    .setAudience(PUBLIC_URL)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(secret));
}

export function grant(key: PlatformKey, claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: WIP,
    sub: 'agent-7',
    aud: PUBLIC_URL,
    jti: `jti-${Math.random()}`,
    iat: now,
    exp: now + 120,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: key.jwk.kid ?? 'k1', typ: 'oauth-wag+jwt' })
    .sign(key.privateKey);
}

export async function redeemAt(server: TestServer | undefined, assertion: string) {
  const response = await fetch(`${server?.info.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: PUBLIC_URL }).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Call a tool as `token`; the client confirms every elicitation unless `confirm` is false. */
export async function callTool(
  server: TestServer | undefined,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  confirm = true,
) {
  const client = await McpTestClient.create({
    baseUrl: String(server?.info.baseUrl),
    transport: 'streamable-http',
    auth: { token },
  }).buildAndConnect();
  client.onElicitation(async () => (confirm ? { action: 'accept', content: {} } : { action: 'decline' }));
  try {
    return await client.tools.call(name, args);
  } finally {
    await client.disconnect();
  }
}

/** Call the registry tool as `token` and read its answer. */
export async function registry(
  server: TestServer | undefined,
  token: string,
  args: Record<string, unknown>,
): Promise<{ result?: Record<string, unknown> | null; error?: string; message?: string; problems?: string[] }> {
  const answer = await callTool(server, token, 'wag-registry', args);
  return answer.json();
}

/** A WAG token's MCP initialize: its HTTP status. */
export async function mcpStatus(server: TestServer | undefined, token: string): Promise<number> {
  const response = await fetch(`${server?.info.baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wag-e2e', version: '1.0.0' } },
    }),
  });
  await response.body?.cancel();
  return response.status;
}

/** The HTTP status `/oauth/userinfo` answers for `token`. */
export async function userInfoStatus(server: TestServer | undefined, token: string): Promise<number> {
  const response = await fetch(`${server?.info.baseUrl}/oauth/userinfo`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await response.body?.cancel();
  return response.status;
}

/** Wait until the registry's maxStalenessSeconds (1 s) has passed on every instance. */
export function afterStaleness(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 1_200));
}
