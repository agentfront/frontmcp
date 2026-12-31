/**
 * FrontMCP as the client of another MCP server: a gateway that signs in there as itself, and one that signs each of its
 * people in with an ID-JAG from the identity provider they came through. The other server is FrontMCP too, so what the
 * gateway sends has to pass the rules of the other specs.
 */
import { randomUUID } from 'node:crypto';

import { requestIdJag } from '@frontmcp/auth';

import { IdentityProvider, type IdpFault } from '../src/idp';
import { newClientKey, type ClientKey } from './support/client-keys';
import { callTool, withMcpClient, type Caller } from './support/mcp-client';
import { ENTERPRISE, MACHINES } from './support/mcp-request';
import {
  accessTokenOf,
  askForToken,
  basic,
  startMcpServer,
  type McpServer,
  type TokenAnswer,
} from './support/mcp-server';
import { ruleTest } from './support/rules';
import { signInThroughProvider } from './support/sign-in';

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const AT_IDP = randomUUID();
const AT_REMOTE = randomUUID();
const ROBOT = {
  clientId: 'robot',
  clientSecret: randomUUID(),
  tokenEndpointAuthMethod: 'client_secret_post',
  grantTypes: ['client_credentials'],
  scope: 'openid',
};

let idp: IdentityProvider;
let remote: McpServer;
let gatewayKey: ClientKey;
const gateways = new Map<string, Promise<McpServer>>();

/** The gateway with this name, started when the first test asks for it. */
function gateway(name: string, auth: () => object, remoteAuth: () => object): Promise<McpServer> {
  const started =
    gateways.get(name) ??
    startMcpServer(auth(), {
      REMOTE_APP: JSON.stringify({
        url: remote.url,
        remoteAuth: remoteAuth(),
        transportOptions: { protocolVersion: '2026-07-28', retryAttempts: 0 },
      }),
    });
  gateways.set(name, started);
  return started;
}

const machineGateway = (name: string, credentials: () => object) =>
  gateway(
    name,
    () => ({ mode: 'public' }),
    () => ({ mode: 'oauth', issuer: remote.issuer, scope: 'chat.read', ...credentials() }),
  );

/** A gateway whose people sign in at the identity provider. */
const enterpriseGateway = (name = 'enterprise', auth: object = {}) =>
  gateway(
    name,
    () => ({
      mode: 'remote',
      provider: idp.issuer,
      clientId: 'gateway',
      clientSecret: AT_IDP,
      scopes: ['openid', 'email', 'offline_access'],
      providerConfig: { id: 'workforce' },
      requireRegisteredClients: false,
      ...auth,
    }),
    () => ({
      mode: 'enterprise',
      idp: { issuer: idp.issuer, clientId: 'gateway', clientSecret: AT_IDP },
      issuer: remote.issuer,
      clientId: 'gateway-at-remote',
      clientSecret: AT_REMOTE,
      scope: 'chat.read',
    }),
  );

const callAs = <T>(server: McpServer, token: TokenAnswer | undefined, tool: string): Promise<T> => {
  const authProvider = token && { token: async () => accessTokenOf(token) };
  return withMcpClient(server.url, { authProvider }, (client) => callTool<T>(client, tool));
};
/** The sign-in extensions that the other server saw the gateway declare. */
async function declaredAtRemote(server: McpServer, token?: TokenAnswer): Promise<string[]> {
  const { extensions } = await callAs<{ extensions: string[] }>(server, token, 'remote.client-extensions');
  return extensions.filter((id) => id === MACHINES || id === ENTERPRISE);
}
const seenAtRemote = (server: McpServer, token?: TokenAnswer) => callAs<Caller>(server, token, 'remote.whoami');

/** Sign this person in at the gateway, through the identity provider. */
async function signIn(server: McpServer, login: string): Promise<TokenAnswer> {
  idp.signedInAs = login;
  return signInThroughProvider(server);
}

/** The answer of `call` once the gateway tries again: after a failed sign-in, the person waits a second or more. */
async function onceItWaited<T>(call: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await call();
    } catch (error) {
      if (tries === 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

/** The token exchanges the identity provider was asked for since `from`. */
const exchangesSince = (from: number) =>
  idp.requests.slice(from).filter(({ params }) => params.get('requested_token_type')?.endsWith(':id-jag'));

beforeAll(async () => {
  gatewayKey = await newClientKey();
  idp = await IdentityProvider.start({
    clients: [],
    people: [
      { login: 'dana', sub: 'u-1', email: 'dana@acme.example' },
      { login: 'gita', sub: 'u-2', email: 'gita@acme.example' },
      { login: 'eve', sub: 'u-3', email: 'eve@acme.example' },
    ],
  });
  const atRemote = { grantTypes: ['client_credentials', JWT_BEARER], scope: 'chat.read' };
  remote = await startMcpServer({
    dcr: {
      clients: [
        {
          ...atRemote,
          clientId: 'gateway-at-remote',
          clientSecret: AT_REMOTE,
          tokenEndpointAuthMethod: 'client_secret_basic',
        },
        {
          ...atRemote,
          clientId: 'gateway-with-key',
          tokenEndpointAuthMethod: 'private_key_jwt',
          jwks: { keys: [gatewayKey.publicJwk] },
        },
      ],
    },
    assertionGrants: {
      issuers: [{ profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true, accessTokenTtlSeconds: 90 }],
    },
  });
  idp.clients.set('gateway', {
    clientId: 'gateway',
    clientSecret: AT_IDP,
    redirectUris: ['http://localhost:*/oauth/provider/workforce/callback'],
    clientIdAt: { [remote.issuer]: 'gateway-at-remote' },
  });
  idp.rules = [
    { clientId: 'gateway', audience: remote.issuer, people: ['eve'], scopes: [], refuse: 'login_required' },
    { clientId: 'gateway', audience: remote.issuer, resource: remote.url, scopes: ['chat.read'] },
  ];
});

beforeEach(() => idp.clearFaults());

afterAll(async () => {
  const started = await Promise.allSettled(gateways.values());
  await Promise.all(started.map((outcome) => outcome.status === 'fulfilled' && outcome.value.stop()));
  await remote?.stop();
  await idp?.stop();
});

it('the other server sees which extensions a client declares', async () => {
  const token = await askForToken(
    remote.tokenEndpoint,
    { grant_type: 'client_credentials' },
    basic('gateway-at-remote', AT_REMOTE, false),
  );
  const seen = await withMcpClient(
    remote.url,
    { authProvider: { token: async () => accessTokenOf(token) } },
    (client) => callTool(client, 'client-extensions'),
    { extensions: { [MACHINES]: {} } },
  );
  expect(seen).toEqual({ extensions: [MACHINES] });
});

describe('a gateway that signs in as itself', () => {
  const asRobot = (clientId: string) => ({ sub: `client:${clientId}`, principal: 'machine', scopes: ['chat.read'] });
  const withSecret = () => machineGateway('secret', () => ({ clientId: 'gateway-at-remote', clientSecret: AT_REMOTE }));

  it('uses a secret', async () => {
    expect(await seenAtRemote(await withSecret())).toMatchObject(asRobot('gateway-at-remote'));
  });

  ruleTest('4.1', 'uses a key', async () => {
    const withKey = await machineGateway('key', () => ({
      clientId: 'gateway-with-key',
      clientKey: gatewayKey.privateJwk,
    }));
    expect(await seenAtRemote(withKey)).toMatchObject(asRobot('gateway-with-key'));
  });

  ruleTest('4.3', 'declares the extension for machines, and only that one', async () => {
    expect(await declaredAtRemote(await withSecret())).toEqual([MACHINES]);
  });
});

describe('a gateway that signs its people in at another server', () => {
  const person = (sub: string) => ({ sub, principal: 'person', clientId: 'gateway-at-remote', scopes: ['chat.read'] });

  ruleTest('4.2', 'is each person there, also when they call at the same time', async () => {
    const server = await enterpriseGateway();
    const [dana, gita] = [await signIn(server, 'dana'), await signIn(server, 'gita')];
    const callers = [dana, gita, dana, gita].map((token) => seenAtRemote(server, token));
    expect(await Promise.all(callers)).toMatchObject([person('u-1'), person('u-2'), person('u-1'), person('u-2')]);
  });

  ruleTest('4.2', 'asks once for a person until their token ends, for this server alone', async () => {
    const server = await enterpriseGateway();
    const dana = await signIn(server, 'dana');
    const from = idp.requests.length;
    await seenAtRemote(server, dana);
    await seenAtRemote(server, dana);
    const [exchange, ...more] = exchangesSince(from);
    expect(more).toEqual([]);
    expect(Object.fromEntries(exchange.params)).toMatchObject({ audience: remote.issuer, resource: remote.url });
    expect(['id_token', 'refresh_token']).toContain(exchange.params.get('subject_token_type')?.split(':').pop());

    await server.aMinuteLater();
    await server.aMinuteLater();
    await seenAtRemote(server, dana);
    expect(exchangesSince(from)).toHaveLength(2);
  });

  const FAULTS: IdpFault[] = [
    'wrong-audience',
    'wrong-client',
    'wrong-resource',
    'wrong-type',
    'expired',
    'wrong-token-type',
    'wrong-issued-token-type',
    'huge',
    'redirect',
    'unavailable',
    'down',
  ];
  for (const fault of FAULTS) {
    ruleTest('4.2', `fails one call when the provider's answer is ${fault}, and works again after it`, async () => {
      const server = await enterpriseGateway();
      const dana = await signIn(server, 'dana');
      idp.fault('token', fault);
      await expect(seenAtRemote(server, dana)).rejects.toThrow();
      idp.clearFaults();
      expect(await onceItWaited(() => seenAtRemote(server, dana))).toMatchObject(person('u-1'));
      expect(idp.elsewhere).toEqual([]);
    });
  }

  ruleTest('4.2', 'tells a person to sign in again when the provider asks for that', async () => {
    const server = await enterpriseGateway();
    await expect(seenAtRemote(server, await signIn(server, 'eve'))).rejects.toThrow(/sign in again/i);
  });

  ruleTest('4.2 and 2.1', 'does not act for a machine, and asks the provider nothing', async () => {
    const server = await enterpriseGateway('with-machines', { clientCredentials: true, dcr: { clients: [ROBOT] } });
    const form = { grant_type: 'client_credentials', client_id: 'robot', client_secret: ROBOT.clientSecret };
    const robot = await askForToken(server.tokenEndpoint, form);
    expect(await callAs<Caller>(server, robot, 'whoami')).toMatchObject({ principal: 'machine' });
    const from = idp.requests.length;
    await expect(seenAtRemote(server, robot)).rejects.toThrow();
    expect(idp.requests.slice(from)).toEqual([]);
  });

  ruleTest('4.2', 'does not write tokens or secrets to its log', async () => {
    const server = await enterpriseGateway();
    const from = idp.requests.length;
    await seenAtRemote(server, await signIn(server, 'dana'));
    const sent = exchangesSince(from).map(({ params }) => params.get('subject_token') ?? '');
    expect(sent).not.toEqual([]);
    for (const secret of [...sent, AT_IDP, AT_REMOTE]) expect(server.log()).not.toContain(secret);
  });

  ruleTest('4.3', 'declares the extension for enterprises, and only that one', async () => {
    const server = await enterpriseGateway();
    expect(await declaredAtRemote(server, await signIn(server, 'dana'))).toEqual([ENTERPRISE]);
  });
});

ruleTest('4.4', 'requestIdJag takes a refresh token, and a client with a key', async () => {
  idp.clients.set('desk', { clientId: 'desk', jwks: { keys: [gatewayKey.publicJwk] } });
  idp.rules.push({ clientId: 'desk', audience: remote.issuer, scopes: ['chat.read'] });
  const { refreshToken } = await idp.signIn('desk', 'dana');
  const request = {
    tokenEndpoint: idp.tokenEndpoint,
    issuer: idp.issuer,
    clientId: 'desk',
    clientKey: gatewayKey.privateJwk,
    subjectToken: refreshToken,
    subjectTokenType: 'refresh_token',
    audience: remote.issuer,
    resource: remote.url,
  };
  const grant = await requestIdJag(request as unknown as Parameters<typeof requestIdJag>[0]);
  expect(grant).toMatchObject({ token_type: 'N_A', scope: 'chat.read' });
});
