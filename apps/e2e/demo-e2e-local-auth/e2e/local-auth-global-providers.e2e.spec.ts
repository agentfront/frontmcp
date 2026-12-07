/**
 * E2E: a `global` authProvidersVault provider holds the server's credential, independent of the caller (#1692). Its
 * factory and refresh get no caller identity, and a signed-in caller's `this.authProviders.refresh()` is refused unless
 * the provider sets `refreshableByCaller: true`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { signInWithApiKey } from './sign-in';

describe('global authProvidersVault providers on a local-mode server', () => {
  let directory: string;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-global-providers-'));
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.auth-providers.ts',
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        INSTANCE_NAME: 'global',
        TOKEN_STORAGE_SQLITE_PATH: join(directory, 'auth.sqlite'),
        JWT_SECRET: 'auth-providers-e2e-jwt-secret-32-bytes-min',
        VAULT_SECRET: 'auth-providers-e2e-vault-secret-32-bytes',
      },
    });
    const accessToken = await signInWithApiKey(server.info.baseUrl, {
      clientId: 'e2e-global-providers',
      redirectUri: 'http://127.0.0.1:65013/callback',
      apiKey: 'sk-test-auth-providers',
    });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token: accessToken },
    }).buildAndConnect();
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  async function call(tool: string, provider: string): Promise<Record<string, unknown>> {
    const result = await client.tools.call(tool, { provider });
    expect(result).toBeSuccessful();
    return result.json<Record<string, unknown>>();
  }

  it("gives a global provider's factory no caller identity, and a user provider's the caller's", async () => {
    expect(await call('read-provider', 'server-key')).toEqual({ token: 'server-key-1', callerFields: [] });
    expect((await call('read-provider', 'github')).callerFields).toEqual(
      expect.arrayContaining(['sessionId', 'userSub']),
    );
  });

  it("refuses a signed-in caller's refresh of a global provider, and keeps its credential", async () => {
    expect(await call('refresh-provider', 'server-key')).toEqual({ refused: 'CREDENTIAL_CHANGE_REFUSED' });
    expect((await call('read-provider', 'server-key')).token).toBe('server-key-1');
  });

  it('refreshes a global provider with refreshableByCaller: true, without the caller identity', async () => {
    expect((await call('read-provider', 'rotating-key')).token).toBe('rotating-key-2');

    expect(await call('refresh-provider', 'rotating-key')).toEqual({ token: 'rotating-key-refreshed-3' });
    expect(await call('read-provider', 'rotating-key')).toEqual({
      token: 'rotating-key-refreshed-3',
      callerFields: [],
    });
  });
});
