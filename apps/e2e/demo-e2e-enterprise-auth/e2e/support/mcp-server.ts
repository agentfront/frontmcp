import { createServer, type AddressInfo } from 'node:net';

import { decodeJwt, type JWTPayload } from 'jose';

import { TestServer } from '@frontmcp/testing';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-enterprise-auth/src/mcp-server/main.ts';

export interface TokenAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** The addresses of an MCP server at /mcp, as its metadata gives them. */
export interface ServerAddresses {
  /** Where this one server listens. */
  baseUrl: string;
  /** The MCP endpoint, which is also its resource identifier. */
  url: string;
  issuer: string;
  tokenEndpoint: string;
  metadata: Record<string, unknown>;
}

/** A running MCP server. */
export interface McpServer extends ServerAddresses {
  /** Everything the server logged. */
  log(): string;
  /** Move the server's clock a minute ahead. */
  aMinuteLater(): Promise<void>;
  stop(): Promise<void>;
}

/** Start the server of this project with the test's part of the `auth` options, on `port` or on a free one. */
export async function startMcpServer(
  auth: object,
  env: Record<string, string> = {},
  port?: number,
): Promise<McpServer> {
  const server = await TestServer.start({
    command: `node --import tsx ${SERVER_ENTRY}`,
    // The ranges of the port registry are shared by every project on the machine
    port: port ?? (await freePort()),
    startupTimeout: 60000,
    env: { AUTH_OPTIONS: JSON.stringify(auth), ...env },
    debug: process.env['DEBUG'] === '1',
  });
  const addresses = await addressesOf(server.info.baseUrl).catch(async (error: unknown) => {
    await server.stop();
    throw error;
  });
  return {
    ...addresses,
    log: () => server.getLogs().join('\n'),
    aMinuteLater: () => moveClock(server),
    stop: () => server.stop(),
  };
}

/** A port of this machine that nothing listens on. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function addressesOf(baseUrl: string): Promise<ServerAddresses> {
  const resource = await getJson(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
  // A public server has no authorization server
  const [authorizationServer] = (resource['authorization_servers'] ?? []) as string[];
  const metadata = authorizationServer ? await getJson(metadataUrl(authorizationServer)) : {};
  return {
    baseUrl,
    url: String(resource['resource']),
    issuer: String(metadata['issuer']),
    tokenEndpoint: String(metadata['token_endpoint']),
    metadata,
  };
}

/** Where an authorization server publishes its metadata: before the path of its issuer (RFC 8414, section 3). */
function metadataUrl(issuer: string): string {
  const { origin, pathname } = new URL(issuer);
  return `${origin}/.well-known/oauth-authorization-server${pathname === '/' ? '' : pathname}`;
}

/** The clock of `src/test-clock.ts`: the server says when it moved. */
async function moveClock(server: TestServer): Promise<void> {
  const moves = () => server.getLogs().filter((line) => line.includes('test clock')).length;
  const before = moves();
  process.kill(server.info.pid ?? 0, 'SIGUSR2');
  for (let tries = 0; moves() === before; tries++) {
    if (tries > 100) throw new Error('the clock of the server did not move');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

type Form = Record<string, string | string[]>;

/** Send a token request as this form; a list repeats its parameter. */
export async function askForToken(
  endpoint: string,
  form: Form,
  headers: Record<string, string> = {},
): Promise<TokenAnswer> {
  const body = new URLSearchParams();
  for (const [name, values] of Object.entries(form)) {
    for (const value of [values].flat()) body.append(name, value);
  }
  const response = await fetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The `Authorization` header of HTTP Basic; `encoded` form-encodes both parts first, as RFC 6749 says. */
export function basic(clientId: string, secret: string, encoded: boolean): Record<string, string> {
  const pair = encoded ? `${formEncoded(clientId)}:${formEncoded(secret)}` : `${clientId}:${secret}`;
  return { authorization: `Basic ${Buffer.from(pair).toString('base64')}` };
}

function formEncoded(text: string): string {
  return new URLSearchParams({ text }).toString().slice('text='.length);
}

/** The access token of an answer; an answer without one is an error that says what came instead. */
export function accessTokenOf({ status, body }: TokenAnswer): string {
  if (typeof body['access_token'] !== 'string') throw new Error(`no token: ${status} ${JSON.stringify(body)}`);
  return body['access_token'];
}

/** What the access token of an answer says, not verified. */
export function claimsOf(answer: TokenAnswer): JWTPayload {
  return decodeJwt(accessTokenOf(answer));
}
