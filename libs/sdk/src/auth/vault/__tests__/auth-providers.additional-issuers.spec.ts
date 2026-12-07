/**
 * `revokeAll()` and `vault.deleteUser()` reach the `user` credentials of a caller whose token comes from an additional
 * issuer (`additionalIssuers`), which are kept under that issuer and the subject, and leave those of the same subject
 * from the server's own issuer.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { AUTH_PROVIDERS_VAULT, type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';

const apiKey = (key: string) => ({ type: 'api_key' as const, key, headerName: 'X-Api-Key' });

@Tool({ name: 'connect', inputSchema: { key: z.string() } })
class ConnectTool extends ToolContext {
  async execute({ key }: { key: string }) {
    await this.authProviders.set('crm', apiKey(key));
    return { connected: true };
  }
}

@Tool({ name: 'disconnect_all', inputSchema: {} })
class DisconnectAllTool extends ToolContext {
  async execute() {
    return { providers: await this.authProviders.revokeAll() };
  }
}

@Tool({ name: 'key_of', inputSchema: {} })
class KeyOfTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('crm');
    return { key: resolved?.credential.type === 'api_key' ? resolved.credential.key : null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ConnectTool, DisconnectAllTool, KeyOfTool] })
class DeskApp {}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;
const PRIMARY = 'https://a.example.com';
const ADDITIONAL = 'https://b.example.com';

const crm: CredentialProviderConfig = { name: 'crm', scope: 'user', loading: 'lazy', factory: async () => null };

let server: TestFetchServer;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

beforeEach(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  server = await createTestFetchServer({
    info: { name: 'desk-issuers', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: PRIMARY,
      providerConfig: { jwks: { keys: [jwk] }, additionalIssuers: [ADDITIONAL] },
      expectedAudience: RESOURCE,
    },
    authProvidersVault: { redactToolResults: false, providers: [crm] },
  } as FrontMcpConfigInput);
});

afterEach(async () => disposeServers([server]));

async function callAs(issuer: string, tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const token = await new SignJWT({ aud: RESOURCE })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer)
    .setSubject('alice')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: tool, arguments: args },
    { headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return message.result?.['structuredContent'];
}

const keyAs = async (issuer: string) => ((await callAs(issuer, 'key_of')) as { key: unknown }).key;
const vault = () => server.instance.getScopes()[0].providers.get(AUTH_PROVIDERS_VAULT);

describe('credentials of a caller from an additional issuer', () => {
  it('are reached by their revokeAll(), and the same subject of the server’s own issuer keeps theirs', async () => {
    await callAs(PRIMARY, 'connect', { key: 'primary-key' });
    await callAs(ADDITIONAL, 'connect', { key: 'additional-key' });

    expect(await callAs(ADDITIONAL, 'disconnect_all')).toEqual({ providers: ['crm'] });
    expect({ additional: await keyAs(ADDITIONAL), primary: await keyAs(PRIMARY) }).toEqual({
      additional: null,
      primary: 'primary-key',
    });
  });

  it('are reached by vault.deleteUser() with their principalIssuer, and only theirs', async () => {
    await callAs(PRIMARY, 'connect', { key: 'primary-key' });
    await callAs(ADDITIONAL, 'connect', { key: 'additional-key' });

    expect(await vault().deleteUser({ sub: 'alice', issuer: ADDITIONAL, principalIssuer: ADDITIONAL })).toEqual([
      'crm',
    ]);
    const afterAdditional = { additional: await keyAs(ADDITIONAL), primary: await keyAs(PRIMARY) };
    await vault().deleteUser({ sub: 'alice', issuer: PRIMARY });

    expect(afterAdditional).toEqual({ additional: null, primary: 'primary-key' });
    expect(await keyAs(PRIMARY)).toBeNull();
  });
});
