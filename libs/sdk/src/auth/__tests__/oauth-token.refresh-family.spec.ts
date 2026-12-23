/**
 * A refresh token and the tokens that replace it on each refresh form one family, the grant of one sign-in. Since
 * 1.14, presenting a token of the family after it was replaced ends the whole family, as RFC 9700 §4.14.2 describes:
 * the token that replaced it is refused too, and the client signs in again. Presenting an authorization code again
 * ends the family issued from it, also after it was refreshed. On the memory and the SQLite token storage.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { type TokenStorageConfig } from '@frontmcp/auth';
import { mkdtemp, rm } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  decodeJwtPayload,
  disposeServers,
  httpGet,
  inputValue,
  PKCE_VERIFIER,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext } from '../../common';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const HOST = 'desk.example.com';
const CLIENT_ID = 'refresh-family-client';
const REDIRECT = 'http://127.0.0.1:5555/cb';

describe.each<[string, (directory: string) => TokenStorageConfig]>([
  ['memory', () => 'memory'],
  ['SQLite', (directory) => ({ sqlite: { path: path.join(directory, 'tokens.sqlite') } })],
])('refresh token families on the %s token storage', (_label, tokenStorageIn) => {
  let directory: string;
  let server: TestFetchServer;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-refresh-family-'));
    server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: {
        mode: 'local',
        tokenStorage: tokenStorageIn(directory),
        dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT] }] },
      },
    });
  });

  afterEach(async () => {
    await disposeServers([server]);
    await rm(directory, { recursive: true, force: true });
  });

  async function signIn(): Promise<string> {
    const page = await httpGet(
      server.handler,
      authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT, state: 's' }),
      HOST,
    );
    const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
    const callback = await httpGet(
      server.handler,
      `/oauth/callback?${new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'nour@example.com' })}`,
      HOST,
    );
    return redirectParams(callback).get('code') ?? '';
  }

  async function token(form: Record<string, string>) {
    const response = await postForm(server.handler, '/oauth/token', form, HOST);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const exchange = (code: string) =>
    token({
      grant_type: 'authorization_code',
      code,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      code_verifier: PKCE_VERIFIER,
    });

  const refresh = (refreshToken: string) =>
    token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID });

  const refreshTokenOf = (answer: { body: Record<string, unknown> }) => String(answer.body['refresh_token']);

  it('keeps refreshing with the token each refresh returns', async () => {
    let current = await exchange(await signIn());
    for (let round = 0; round < 3; round++) {
      current = await refresh(refreshTokenOf(current));
      expect(current.status).toBe(200);
    }
  });

  it('names the time of the sign-in (auth_time) in the access token, also after a refresh', async () => {
    const before = Math.floor(Date.now() / 1000);
    const issued = await exchange(await signIn());
    const authTime = decodeJwtPayload(String(issued.body['access_token']))['auth_time'];
    expect(authTime).toBeGreaterThanOrEqual(before);

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    const refreshed = await refresh(refreshTokenOf(issued)).finally(() => clock.mockRestore());

    expect(refreshed.status).toBe(200);
    expect(decodeJwtPayload(String(refreshed.body['access_token']))['auth_time']).toBe(authTime);
  });

  it('refuses a replaced refresh token, and then the token that replaced it', async () => {
    const issued = await exchange(await signIn());
    const replaced = await refresh(refreshTokenOf(issued));
    expect(replaced.status).toBe(200);

    expect((await refresh(refreshTokenOf(issued))).body).toMatchObject({ error: 'invalid_grant' });
    expect((await refresh(refreshTokenOf(replaced))).body).toMatchObject({ error: 'invalid_grant' });
  });

  it('ends only the family of the replaced token: another sign-in of the same client keeps refreshing', async () => {
    const first = await exchange(await signIn());
    const second = await exchange(await signIn());
    await refresh(refreshTokenOf(first));

    await refresh(refreshTokenOf(first));

    expect((await refresh(refreshTokenOf(second))).status).toBe(200);
  });

  it('ends the family issued from a code when the code is presented again, also after a refresh', async () => {
    const code = await signIn();
    const issued = await exchange(code);
    const refreshed = await refresh(refreshTokenOf(issued));
    expect(refreshed.status).toBe(200);

    expect((await exchange(code)).body).toMatchObject({ error: 'invalid_grant' });
    expect((await refresh(refreshTokenOf(refreshed))).body).toMatchObject({ error: 'invalid_grant' });
  });
});
