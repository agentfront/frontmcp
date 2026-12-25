/**
 * authProvidersVault keeps the credentials it acquires in the server's Redis or SQLite `auth.tokenStorage`, encrypted,
 * so a credential acquired before a restart is served after it; with `useSharedStorage: false` each process keeps its own.
 * The key comes from VAULT_SECRET, never JWT_SECRET: production does not start without it (BC2-025).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { startAgain } from './restart';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.auth-providers.ts';
const JWT_SECRET = 'auth-providers-e2e-jwt-secret-32-bytes-min';
const VAULT_SECRET = 'auth-providers-e2e-vault-secret-32-bytes';
const MCP_SESSION_SECRET = 'auth-providers-e2e-session-secret-32-bytes';
/** Outside the ports a system gives to outgoing connections, so nothing takes it between two starts. */
const PORT = 23593;

describe('authProvidersVault on a local-mode server with a SQLite auth.tokenStorage', () => {
  let directory: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-auth-providers-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function startServer(instanceName: string, sqlitePath: string, extraEnv: Record<string, string>, port = PORT) {
    return TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      port,
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        INSTANCE_NAME: instanceName,
        TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
        JWT_SECRET,
        VAULT_SECRET,
        ...extraEnv,
      },
    });
  }

  async function githubTokenOf(baseUrl: string, accessToken: string): Promise<unknown> {
    const client = await McpTestClient.create({
      baseUrl,
      transport: 'streamable-http',
      auth: { token: accessToken },
    }).buildAndConnect();
    try {
      return (await client.tools.call('read-github-credential', {})).json<{ token: unknown }>().token;
    } finally {
      await client.disconnect();
    }
  }

  /** The GitHub token a user gets from a server, then from a second server started on the same port and file. */
  async function githubTokensAcrossARestart(sqlitePath: string, extraEnv: Record<string, string> = {}) {
    const first = await startServer('first', sqlitePath, extraEnv);
    let accessToken: string;
    let beforeRestart: unknown;
    try {
      accessToken = await signInWithApiKey(first.info.baseUrl, {
        clientId: 'auth-providers-client',
        redirectUri: 'http://127.0.0.1:9879/callback',
        apiKey: 'sk-test-auth-providers',
      });
      beforeRestart = await githubTokenOf(first.info.baseUrl, accessToken);
    } finally {
      await first.stop();
    }

    const second = await startAgain(first, (port) => startServer('second', sqlitePath, extraEnv, port));
    try {
      return { beforeRestart, afterRestart: await githubTokenOf(second.info.baseUrl, accessToken) };
    } finally {
      await second.stop();
    }
  }

  it('revokes, in one call, a credential written before VAULT_SECRET changed to a new secret', async () => {
    const sqlitePath = join(directory, 'rotated-secret.sqlite');
    const first = await startServer('first', sqlitePath, {});
    let accessToken: string;
    try {
      accessToken = await signInWithApiKey(first.info.baseUrl, {
        clientId: 'auth-providers-client',
        redirectUri: 'http://127.0.0.1:9879/callback',
        apiKey: 'sk-test-auth-providers',
      });
      expect(await githubTokenOf(first.info.baseUrl, accessToken)).toBe('github-first-1');
    } finally {
      await first.stop();
    }

    const env = { VAULT_SECRET: `${VAULT_SECRET}-next`, VAULT_SECRET_PREVIOUS: VAULT_SECRET, GITHUB_ON_REVOKE: '1' };
    const rotated = await startAgain(first, (port) => startServer('rotated', sqlitePath, env, port));
    try {
      const client = await McpTestClient.create({
        baseUrl: rotated.info.baseUrl,
        transport: 'streamable-http',
        auth: { token: accessToken },
      }).buildAndConnect();
      try {
        expect((await client.tools.call('revoke-github', {})).json()).toEqual({
          revoked: true,
          upstreamRevocations: 1,
        });
        expect((await client.tools.call('read-github-credential', {})).json()).toEqual({ token: 'github-rotated-1' });
      } finally {
        await client.disconnect();
      }
    } finally {
      await rotated.stop();
    }
  }, 180000);

  it('serves a credential acquired before a restart after it, and writes it encrypted', async () => {
    const sqlitePath = join(directory, 'shared.sqlite');

    expect(await githubTokensAcrossARestart(sqlitePath)).toEqual({
      beforeRestart: 'github-first-1',
      afterRestart: 'github-first-1',
    });
    const storedBytes = [sqlitePath, `${sqlitePath}-wal`]
      .filter((file) => existsSync(file))
      .map((file) => readFileSync(file).toString('latin1'))
      .join('');
    expect(storedBytes).not.toContain('github-first-1');
  }, 180000);

  it('acquires the credential again after a restart with useSharedStorage: false', async () => {
    expect(
      await githubTokensAcrossARestart(join(directory, 'not-shared.sqlite'), {
        AUTH_PROVIDERS_SHARED_STORAGE: 'false',
      }),
    ).toEqual({ beforeRestart: 'github-first-1', afterRestart: 'github-second-1' });
  }, 180000);

  it('never encrypts with JWT_SECRET: without VAULT_SECRET, development does not find them after a restart', async () => {
    expect(
      await githubTokensAcrossARestart(join(directory, 'no-vault-secret.sqlite'), {
        VAULT_SECRET: '',
        NODE_ENV: 'development',
      }),
    ).toEqual({ beforeRestart: 'github-first-1', afterRestart: 'github-second-1' });
  }, 180000);

  it('does not start in production without VAULT_SECRET, and names it', async () => {
    const outcome = await startServer('production', join(directory, 'production.sqlite'), {
      VAULT_SECRET: '',
      NODE_ENV: 'production',
      MCP_SESSION_SECRET,
    }).then(
      async (server) => {
        await server.stop();
        return 'started';
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(outcome).toMatch(
      /VAULT_SECRET is required in production: authProvidersVault keeps credentials in auth\.tokenStorage/,
    );
    expect(outcome).toMatch(/set VAULT_SECRET to the value of JWT_SECRET/);
    expect(outcome).not.toContain(JWT_SECRET);
  }, 120000);

  it('treats a VAULT_SECRET of only spaces as unset: production does not start, and names it', async () => {
    const outcome = await startServer('production-blank', join(directory, 'production-blank.sqlite'), {
      VAULT_SECRET: '   ',
      NODE_ENV: 'production',
      MCP_SESSION_SECRET,
    }).then(
      async (server) => {
        await server.stop();
        return 'started';
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(outcome).toMatch(/VAULT_SECRET is required in production/);
  }, 120000);

  it('treats a VAULT_SECRET of only spaces as unset in development: no key is derived from it', async () => {
    expect(
      await githubTokensAcrossARestart(join(directory, 'blank-vault-secret.sqlite'), {
        VAULT_SECRET: '   ',
        NODE_ENV: 'development',
      }),
    ).toEqual({ beforeRestart: 'github-first-1', afterRestart: 'github-second-1' });
  }, 180000);

  it('serves a credential across a restart in production with VAULT_SECRET', async () => {
    expect(
      await githubTokensAcrossARestart(join(directory, 'production-vault-secret.sqlite'), {
        NODE_ENV: 'production',
        MCP_SESSION_SECRET,
      }),
    ).toEqual({ beforeRestart: 'github-first-1', afterRestart: 'github-first-1' });
  }, 180000);
});
