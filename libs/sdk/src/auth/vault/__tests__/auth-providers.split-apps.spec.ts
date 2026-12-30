/**
 * Apps with their own auth on one server keep their users' `user` credentials apart, also when the vault store is
 * shared: a subject of one app's issuer is not the same subject of another's. A server with one auth keeps the bare key.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { type Scope } from '../../../scope/scope.instance';
import { createServerFetchHandler } from '../../../transport/web-fetch-handler';

const apiKey = (key: string) => ({ type: 'api_key' as const, key, headerName: 'X-Api-Key' });

@Tool({ name: 'connect', inputSchema: { key: z.string() } })
class ConnectTool extends ToolContext {
  async execute({ key }: { key: string }) {
    await this.authProviders.set('crm', apiKey(key));
    return { connected: true };
  }
}

@Tool({ name: 'key_of', inputSchema: {} })
class KeyOfTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('crm');
    return { key: resolved?.credential.type === 'api_key' ? resolved.credential.key : null };
  }
}

const HOST = 'gateway.example.com';
const DESK_ISSUER = 'https://desk-idp.example.com';
const PAYROLL_ISSUER = 'https://payroll-idp.example.com';
const crm: CredentialProviderConfig = { name: 'crm', scope: 'user', loading: 'lazy', factory: async () => null };

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let jwk: Record<string, unknown>;
let savedSecret: string | undefined;
const servers: Array<{ instance: FrontMcpInstance; handler: (request: Request) => Promise<Response> }> = [];

beforeAll(async () => {
  savedSecret = process.env['VAULT_SECRET'];
  process.env['VAULT_SECRET'] = 'split-apps-vault-secret-0123456789abcdef';
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

afterAll(async () => {
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['VAULT_SECRET'];
  else process.env['VAULT_SECRET'] = savedSecret;
});

const transparent = (provider: string, path: string) => ({
  mode: 'transparent' as const,
  provider,
  providerConfig: { jwks: { keys: [jwk] } },
  expectedAudience: `http://${HOST}${path}`,
});

async function serverOf(desk: unknown, payroll: unknown, auth?: unknown, provider = crm) {
  @App({ id: 'desk', name: 'Desk', ...(desk ? { auth: desk } : {}), tools: [ConnectTool, KeyOfTool] } as never)
  class DeskApp {}
  @App({
    id: 'payroll',
    name: 'Payroll',
    ...(payroll ? { auth: payroll } : {}),
    tools: [ConnectTool, KeyOfTool],
  } as never)
  class PayrollApp {}
  const storage = new MemoryStorageAdapter();
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'gateway', version: '1.0.0' },
    apps: [DeskApp, PayrollApp],
    splitByApp: true,
    ...(auth ? { auth } : {}),
    logging: { level: LogLevel.Off },
    authProvidersVault: { providers: [provider], storage: { adapter: storage } },
  } as unknown as FrontMcpConfigInput);
  const server = {
    instance,
    handler: createServerFetchHandler(instance.getPrimaryScope() as Scope, instance.getScopes() as Scope[]),
  };
  servers.push(server);
  return server;
}

async function call(
  server: { handler: (request: Request) => Promise<Response> },
  app: string,
  issuer: string,
  tool: string,
  args: Record<string, unknown> = {},
) {
  const token = await new SignJWT({ aud: `http://${HOST}/${app}` })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer)
    .setSubject('1042')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  const { message } = await rpc20260728(
    server.handler as never,
    'tools/call',
    { name: tool, arguments: args },
    { path: `/${app}`, headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return message.result?.['structuredContent'] as Record<string, unknown> | undefined;
}

describe('user credentials of apps with their own auth on one shared vault store', () => {
  it("are not read by the same subject of another app's issuer", async () => {
    const server = await serverOf(transparent(DESK_ISSUER, '/desk'), transparent(PAYROLL_ISSUER, '/payroll'));
    await call(server, 'desk', DESK_ISSUER, 'connect', { key: 'desk-key' });

    expect(await call(server, 'payroll', PAYROLL_ISSUER, 'key_of')).toEqual({ key: null });
    expect(await call(server, 'desk', DESK_ISSUER, 'key_of')).toEqual({ key: 'desk-key' });
  });

  it('are shared by apps whose own auth names the same issuer', async () => {
    const server = await serverOf(transparent(DESK_ISSUER, '/desk'), transparent(DESK_ISSUER, '/payroll'));
    await call(server, 'desk', DESK_ISSUER, 'connect', { key: 'one-person' });

    expect(await call(server, 'payroll', DESK_ISSUER, 'key_of')).toEqual({ key: 'one-person' });
  });
});

describe('session credentials of callers without a session, on one shared vault store', () => {
  const sessionCrm: CredentialProviderConfig = { ...crm, scope: 'session' };

  it('are not read by the same subject at an app that signs users in at another provider', async () => {
    const server = await serverOf(
      transparent(DESK_ISSUER, '/desk'),
      transparent(PAYROLL_ISSUER, '/payroll'),
      undefined,
      sessionCrm,
    );
    await call(server, 'desk', DESK_ISSUER, 'connect', { key: 'desk-key' });

    expect(await call(server, 'payroll', PAYROLL_ISSUER, 'key_of')).toEqual({ key: null });
    expect(await call(server, 'desk', DESK_ISSUER, 'key_of')).toEqual({ key: 'desk-key' });
  });

  it('are shared by apps with one sign-in, as before', async () => {
    const server = await serverOf(
      transparent(DESK_ISSUER, '/desk'),
      transparent(DESK_ISSUER, '/payroll'),
      undefined,
      sessionCrm,
    );
    await call(server, 'desk', DESK_ISSUER, 'connect', { key: 'one-person' });

    expect(await call(server, 'payroll', DESK_ISSUER, 'key_of')).toEqual({ key: 'one-person' });
  });
});
