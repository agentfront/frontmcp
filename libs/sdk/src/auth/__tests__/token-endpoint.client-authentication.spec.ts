/**
 * How a client authenticates at `/oauth/token` (RFC 6749 §2.3): by one method in a request, for every grant, with HTTP
 * Basic credentials that are form-encoded or not. A request may name this server as `resource` once or several times.
 */
import 'reflect-metadata';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
  disposeServers,
  httpGet,
  inputValue,
  PKCE_VERIFIER,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, type FrontMcpConfigInput } from '../../common';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const SPECIAL_SECRET = 'a+b %/=&:c%2Bd gr\u00fcn \u2713';

const machine = (clientId: string, clientSecret: string) => ({
  clientId,
  clientSecret,
  tokenEndpointAuthMethod: 'client_secret_basic' as const,
  grantTypes: ['client_credentials' as const],
  scope: 'reports:read',
});

let server: TestFetchServer;

beforeAll(async () => {
  server = await createTestFetchServer({
    info: { name: 'client-authentication', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      clientCredentials: true,
      allowedScopes: ['reports:read'],
      dcr: {
        clients: [
          machine('agent', 'agent-test-value'),
          machine('special agent', SPECIAL_SECRET),
          machine('latin', 'gr\u00fcn'),
          {
            clientId: 'dashboard',
            clientSecret: 'dash+board%2Fvalue',
            tokenEndpointAuthMethod: 'client_secret_basic',
            redirectUris: [REDIRECT_URI],
          },
        ],
      },
    },
  } as unknown as FrontMcpConfigInput);
});

afterAll(() => disposeServers([server]));

const base64 = (text: string) => Buffer.from(text).toString('base64');
const asSent = (id: string, secret: string) => ({ authorization: `Basic ${base64(`${id}:${secret}`)}` });
const formEncoded = (id: string, secret: string) => asSent(encodeURIComponent(id), encodeURIComponent(secret));

async function token(form: Record<string, string> | URLSearchParams, headers: Record<string, string> = {}) {
  const response =
    form instanceof URLSearchParams
      ? await server.handler(
          new Request(`${RESOURCE}/oauth/token`, {
            method: 'POST',
            headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...headers },
            body: form.toString(),
          }),
        )
      : await postForm(server.handler, '/oauth/token', form, HOST, headers);
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, challenge: response.headers.get('www-authenticate'), body, error: body['error'] };
}

const machineGrant = { grant_type: 'client_credentials' };

async function signIn(): Promise<Record<string, string>> {
  const browser = new CookieJar();
  const path = authorizePath({ client_id: 'dashboard', redirect_uri: REDIRECT_URI, state: 'st' });
  const page = await httpGet(server.handler, path, HOST, {}, browser);
  const form = { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '', email: 'dana@example.com' };
  const callback = await postForm(server.handler, '/oauth/callback', form, HOST, { origin: RESOURCE }, browser);
  const code = redirectParams(callback).get('code') ?? '';
  return { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: PKCE_VERIFIER };
}

describe('HTTP Basic at the token endpoint', () => {
  it('takes the id and secret form-encoded, as RFC 6749 writes them', async () => {
    expect((await token(machineGrant, formEncoded('special agent', SPECIAL_SECRET))).status).toBe(200);
    expect((await token(machineGrant, formEncoded('agent', 'agent-test-value'))).status).toBe(200);
  });

  it('takes them as they are, as the MCP SDK sends them', async () => {
    expect((await token(machineGrant, asSent('special agent', SPECIAL_SECRET))).status).toBe(200);
    expect((await token(machineGrant, { authorization: `Basic ${btoa('latin:gr\u00fcn')}` })).status).toBe(200);
  });

  it('takes the same secret in the body', async () => {
    const form = { ...machineGrant, client_id: 'special agent', client_secret: SPECIAL_SECRET };

    expect((await token(form)).status).toBe(200);
  });

  it('takes a client_id in the body that names the same client, in either spelling', async () => {
    const header = formEncoded('special agent', SPECIAL_SECRET);

    expect((await token({ ...machineGrant, client_id: 'special agent' }, header)).status).toBe(200);
    expect((await token({ ...machineGrant, client_id: 'agent' }, header)).error).toBe('invalid_request');
  });

  it('exchanges and refreshes a code for a client with either spelling of its secret', async () => {
    const issued = await token(await signIn(), asSent('dashboard', 'dash+board%2Fvalue'));
    const form = { grant_type: 'refresh_token', refresh_token: String(issued.body['refresh_token']) };
    const refreshed = await token(form, formEncoded('dashboard', 'dash+board%2Fvalue'));

    expect([issued.status, refreshed.status]).toEqual([200, 200]);
  });

  it('answers one wrong secret once, whatever its spellings, and counts one failed attempt', async () => {
    const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
    const counted = jest.spyOn(auth, 'countAttempt');

    const refused = await token(machineGrant, asSent('agent', 'not%20the+one'));

    expect([refused.status, refused.error]).toEqual([401, 'invalid_client']);
    expect(refused.challenge).toBe('Basic realm="oauth"');
    expect(counted).toHaveBeenCalledTimes(1);
    counted.mockRestore();
  });

  it.each([':agent-test-value', 'agent'])('refuses credentials without a client id or a secret: %s', async (pair) => {
    const refused = await token(machineGrant, { authorization: `Basic ${base64(pair)}` });

    expect([refused.status, refused.error]).toEqual([401, 'invalid_client']);
  });
});

describe('One client authentication method in a token request', () => {
  const withSecret = { client_id: 'agent', client_secret: 'agent-test-value' };
  const withAssertion = { client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER, client_assertion: 'a.b.c' };
  const grants: Array<Record<string, string>> = [
    machineGrant,
    { grant_type: 'authorization_code', code: 'c', redirect_uri: REDIRECT_URI, code_verifier: PKCE_VERIFIER },
    { grant_type: 'refresh_token', refresh_token: 'r' },
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion: 'a.b.c' },
  ];

  it.each(grants)('is asked for by the grant $grant_type', async (grant) => {
    const answers = [
      await token({ ...grant, ...withSecret }, asSent('agent', 'agent-test-value')),
      await token({ ...grant, ...withAssertion }, asSent('agent', 'agent-test-value')),
      await token({ ...grant, ...withSecret, ...withAssertion }),
    ];

    expect(answers.map(({ status, error }) => [status, error])).toEqual(Array(3).fill([400, 'invalid_request']));
  });

  it('does not count a parameter without a value', async () => {
    const blank = { client_secret: '', client_assertion: '', client_assertion_type: '', client_id: '' };

    expect((await token({ ...machineGrant, ...blank }, asSent('agent', 'agent-test-value'))).status).toBe(200);
  });
});

describe('The resource and authorization_details of a token request', () => {
  const header = asSent('agent', 'agent-test-value');
  const withResources = (...resources: string[]) =>
    new URLSearchParams([...Object.entries(machineGrant), ...resources.map((value) => ['resource', value])]);

  it('may name this server once, several times or not at all', async () => {
    for (const resources of [[], [''], [RESOURCE], [RESOURCE, `${RESOURCE}/`]]) {
      expect((await token(withResources(...resources), header)).status).toBe(200);
    }
  });

  it.each([
    ['another server', ['https://other.example.com/mcp']],
    ['this server and another', [RESOURCE, 'https://other.example.com/mcp']],
    ['this server with a fragment', [`${RESOURCE}/#tools`]],
    ['no URL', ['desk']],
  ])('may not name %s', async (_label, resources) => {
    const refused = await token(withResources(...resources), header);

    expect([refused.status, refused.error]).toEqual([400, 'invalid_target']);
  });

  it('is checked for a code and a refresh too, before the code is used', async () => {
    const dashboard = asSent('dashboard', 'dash+board%2Fvalue');
    const exchange = await signIn();
    const other = { resource: 'https://other.example.com/mcp' };

    const refused = await token({ ...exchange, ...other }, dashboard);
    const issued = await token({ ...exchange, resource: RESOURCE }, dashboard);
    const refresh = { grant_type: 'refresh_token', refresh_token: String(issued.body['refresh_token']) };
    const refusedRefresh = await token({ ...refresh, ...other }, dashboard);

    expect([refused.error, issued.status, refusedRefresh.error]).toEqual(['invalid_target', 200, 'invalid_target']);
    expect((await token({ ...refresh, resource: RESOURCE }, dashboard)).status).toBe(200);
  });

  it('has no authorization_details, or an empty list of them', async () => {
    const asked = (value: string) => token({ ...machineGrant, authorization_details: value }, header);

    expect((await asked('[]')).status).toBe(200);
    for (const value of ['[{"type":"report"}]', '{}', 'report']) {
      const refused = await asked(value);
      expect([refused.status, refused.error]).toEqual([400, 'invalid_authorization_details']);
    }
  });
});
