/**
 * A client acting for itself is what its `dcr.clients` entry says now: its token, and the work it started, end once the
 * entry is gone, lacks the grant or a scope, or authenticates in another way. A replaced secret ends nothing.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair } from 'jose';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type EventSubscriber, type FrontMcpConfigInput } from '../../common';
import { entryPushCheck } from '../../common/utils/workload-owner.utils';
import { WorkloadEntryDisabledError } from '../../errors';
import { reauthorizeWorkloadOwner } from '../../event/event-reauthorization';
import { eventSubscriberOf } from '../../event/event-subscriber';
import { assertRunOwnerLive, runOwnerOf, runWorkloadOf } from '../../job/job-run-access';
import { type Scope } from '../../scope/scope.instance';

const HOST = 'desk.example.com';
const SECRET = 'robot-test-value';
const NEXT_SECRET = 'robot-next-test-value';
const ROBOT = {
  clientId: 'robot',
  clientSecret: SECRET,
  tokenEndpointAuthMethod: 'client_secret_post',
  grantTypes: ['client_credentials'],
  scope: 'chat.read chat.write',
};

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { principal: this.auth.principal?.kind, authInfo: { ...this.authInfo, token: undefined } };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const servers: TestFetchServer[] = [];
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 's'.repeat(64);
});

afterAll(async () => {
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

/** The server as it is configured now; each one signs with the same key, as after a restart. */
async function serverWith(client: object | undefined, auth: object = {}): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      clientCredentials: true,
      allowedScopes: ['chat.read', 'chat.write'],
      dcr: { clients: client ? [client] : [] },
      ...auth,
    },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

async function tokenAt(server: TestFetchServer, form: Record<string, string> = {}) {
  const request = { grant_type: 'client_credentials', client_id: 'robot', client_secret: SECRET, ...form };
  const response = await postForm(server.handler, '/oauth/token', request, HOST);
  return { status: response.status, body: (await response.json()) as Record<string, string | number> };
}

async function callAt(server: TestFetchServer, token: unknown) {
  const headers = { host: HOST, authorization: `Bearer ${String(token)}` };
  const params = { name: 'whoami', arguments: {} };
  const { status, message } = await rpc20260728(server.handler, 'tools/call', params, { headers });
  const result = message?.result as { structuredContent?: Record<string, unknown> } | undefined;
  return { status, caller: result?.structuredContent };
}

const { scope: _scope, ...withoutScope } = ROBOT;

const CHANGES: Array<[string, boolean, () => Promise<[object | undefined, object?]>]> = [
  ['is as it was', true, async () => [ROBOT]],
  ['has a new secret', true, async () => [{ ...ROBOT, clientSecret: NEXT_SECRET }]],
  ['sends its secret another way', true, async () => [{ ...ROBOT, tokenEndpointAuthMethod: 'client_secret_basic' }]],
  ['is gone', false, async () => [undefined]],
  ['lost the grant', false, async () => [{ ...ROBOT, grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer'] }]],
  ['lost a scope', false, async () => [{ ...ROBOT, scope: 'chat.read' }]],
  ['lost every scope', false, async () => [withoutScope]],
  ['may have fewer scopes on this server', false, async () => [ROBOT, { allowedScopes: ['chat.read'] }]],
  ['has no server that takes the grant', false, async () => [ROBOT, { clientCredentials: false }]],
  [
    'has a key now',
    false,
    async () => {
      const { publicKey } = await generateKeyPair('ES256');
      const { clientSecret: _secret, ...rest } = ROBOT;
      const jwks = { keys: [await exportJWK(publicKey)] };
      return [{ ...rest, tokenEndpointAuthMethod: 'private_key_jwt', jwks }];
    },
  ],
];

describe('a client that acts for itself', () => {
  let token: string;
  let authInfo: Record<string, unknown>;
  let subscriber: EventSubscriber;

  beforeAll(async () => {
    const server = await serverWith(ROBOT);
    token = String((await tokenAt(server)).body['access_token']);
    const { caller } = await callAt(server, token);
    expect(caller?.['principal']).toBe('machine');
    authInfo = caller?.['authInfo'] as Record<string, unknown>;
    const stored = eventSubscriberOf(authInfo)?.subscriber;
    if (!stored) throw new Error('no subscriber');
    subscriber = stored;
  });

  it.each(CHANGES)('that %s: its token and its work go on is %s', async (_name, goesOn, change) => {
    const server = await serverWith(...(await change()));
    const { auth } = server.instance.getScopes()[0] as Scope;

    expect((await callAt(server, token)).status).toBe(goesOn ? 200 : 401);
    await expect(entryPushCheck(auth, authInfo)?.()).resolves.toBe(goesOn);
    await expect(reauthorizeWorkloadOwner({ auth } as never, subscriber)).resolves.toMatchObject({
      outcome: goesOn ? 'granted' : 'refused',
    });
    const run = assertRunOwnerLive(auth, { ...runOwnerOf(authInfo, undefined), ...runWorkloadOf(authInfo) });
    if (goesOn) await expect(run).resolves.toBeUndefined();
    else await expect(run).rejects.toBeInstanceOf(WorkloadEntryDisabledError);
  });

  it('is what stored work names: work whose owner does not say which client it was has ended', async () => {
    const { auth } = (await serverWith(ROBOT)).instance.getScopes()[0] as Scope;
    const { client, ...unnamed } = subscriber;

    expect(client).toEqual({ clientId: 'robot', proof: 'secret', scopes: ['chat.read', 'chat.write'] });
    await expect(reauthorizeWorkloadOwner({ auth } as never, unnamed)).resolves.toMatchObject({ outcome: 'refused' });
  });
});

describe('what a client signs in with', () => {
  it('is one of two secrets while one replaces the other', async () => {
    const server = await serverWith({ ...ROBOT, clientSecret: [NEXT_SECRET, SECRET] });
    const statuses = [NEXT_SECRET, SECRET, 'another'].map(async (secret) => {
      return (await tokenAt(server, { client_secret: secret })).status;
    });
    expect(await Promise.all(statuses)).toEqual([200, 200, 401]);
  });

  it('gives tokens that live as long as its entry says, which the answer names', async () => {
    const { body } = await tokenAt(await serverWith({ ...ROBOT, accessTokenTtlSeconds: 90 }));
    const { exp, iat } = decodeJwtPayload(String(body['access_token']));
    expect([body['expires_in'], Number(exp) - Number(iat)]).toEqual([90, 90]);
  });

  it.each([
    ['the two values of clientSecret are the same', { clientSecret: [SECRET, SECRET] }],
    ['blank', { clientSecret: [SECRET, '  '] }],
    ['clientSecret', { clientSecret: ['a', 'b', 'c'] }],
    ['accessTokenTtlSeconds must be', { accessTokenTtlSeconds: 3601 }],
    ['accessTokenTtlSeconds must be', { accessTokenTtlSeconds: 0 }],
    [
      'accessTokenTtlSeconds is for',
      { accessTokenTtlSeconds: 60, grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer'] },
    ],
    ['jwksUri must be https', { jwksUri: 'http://keys.example.com/jwks' }],
    ['jwks or jwksUri, not both', { jwksUri: 'https://keys.example.com/jwks', jwks: { keys: [] } }],
    ['jwks cannot be used', { jwks: { keys: [{ kty: 'oct', k: 'c2VjcmV0' }] } }],
  ])('stops the start when it cannot be used: %s', async (problem, settings) => {
    await expect(serverWith({ ...ROBOT, ...settings })).rejects.toThrow(problem);
  });
});
