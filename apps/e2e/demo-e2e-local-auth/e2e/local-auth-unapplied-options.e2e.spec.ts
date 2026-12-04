/**
 * E2E: authProvidersVault options accepted but not applied yet. A provider's `loading: 'eager'` and `required` are
 * named at startup; the first `this.authProviders.get()` given `scopes` or `timeout` logs one warning. The credential
 * is acquired as without them, on first access.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { signInWithApiKey } from './sign-in';

const STARTUP_NOTE = 'sets options not applied yet';
const GET_NOTE = 'given scopes or timeout';

describe('authProvidersVault options not applied yet', () => {
  let directory: string;
  let server: TestServer;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-unapplied-options-'));
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.auth-providers.ts',
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        INSTANCE_NAME: 'unapplied',
        TOKEN_STORAGE_SQLITE_PATH: join(directory, 'auth.sqlite'),
        JWT_SECRET: 'auth-providers-e2e-jwt-secret-32-bytes-min',
        VAULT_SECRET: 'auth-providers-e2e-vault-secret-32-bytes',
        AUTH_PROVIDERS_UNAPPLIED_OPTIONS: '1',
      },
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  it("names the provider's loading: 'eager' and required at startup", () => {
    const notes = server.getLogs().filter((line) => line.includes(STARTUP_NOTE));

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('provider "github"');
    expect(notes[0]).toContain("loading: 'eager'");
    expect(notes[0]).toContain('required');
  });

  it('acquires the credential on first access, applies neither scopes nor timeout, and says so once', async () => {
    const accessToken = await signInWithApiKey(server.info.baseUrl, {
      clientId: 'e2e-unapplied-options',
      redirectUri: 'http://127.0.0.1:65012/callback',
      apiKey: 'sk-test-auth-providers',
    });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token: accessToken },
    }).buildAndConnect();
    try {
      const first = await client.tools.call('read-github-credential-scoped', {});
      const second = await client.tools.call('read-github-credential-scoped', {});

      // The first acquisition happens on this first read: `eager` loaded nothing at startup
      expect(first.json<{ token: string }>().token).toBe('github-unapplied-1');
      expect(second.json<{ token: string }>().token).toBe('github-unapplied-1');
      expect(server.getLogs().filter((line) => line.includes(GET_NOTE))).toHaveLength(1);
    } finally {
      await client.disconnect();
    }
  });
});
