/**
 * E2E: the sign-in extensions of MCP on `frontmcp build --target cloudflare`, for machines (client credentials) and for
 * people an identity provider names (ID-JAG). The auth store Durable Object, kept in wrangler's local state, records
 * what was used, so it holds in a fresh isolate too. As a gateway, the Worker signs in at another MCP server itself.
 */
import { ClientCredentialsProvider, StaticPrivateKeyJwtProvider } from '@modelcontextprotocol/client';

import { bytesToHex, randomBytes, randomUUID } from '@frontmcp/utils';

import {
  assertionForm,
  clientAssertion,
  newClientKey,
  type ClientKey,
} from '../../demo-e2e-enterprise-auth/e2e/support/client-keys';
import { callTool, whoami, withMcpClient, type Caller } from '../../demo-e2e-enterprise-auth/e2e/support/mcp-client';
import { announcedAt, ENTERPRISE, MACHINES } from '../../demo-e2e-enterprise-auth/e2e/support/mcp-request';
import {
  accessTokenOf,
  askForToken,
  startMcpServer,
  type McpServer,
  type TokenAnswer,
} from '../../demo-e2e-enterprise-auth/e2e/support/mcp-server';
import { ruleTest } from '../../demo-e2e-enterprise-auth/e2e/support/rules';
import { signInThroughProvider } from '../../demo-e2e-enterprise-auth/e2e/support/sign-in';
import { IdentityProvider } from '../../demo-e2e-enterprise-auth/src/idp';
import { buildWorker, EnterpriseAuthWorker, type WorkerSettings } from './helpers/enterprise-auth-worker';

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const START_LIMIT_MS = 170_000;
const SECRET = randomUUID();
const AT_IDP = randomUUID();
const JWT_SECRET = bytesToHex(randomBytes(32));

let idp: IdentityProvider;
let key: ClientKey;
let authOptions: string;
let restoreWranglerToml: (() => void) | undefined;
let worker: EnterpriseAuthWorker | undefined;
let remote: McpServer | undefined;

/** Replace the running Worker by a fresh isolate with these settings, on the same port and Durable Objects. */
async function startWorker(settings: WorkerSettings): Promise<EnterpriseAuthWorker> {
  const port = worker?.port;
  await worker?.stop();
  worker = undefined;
  worker = await EnterpriseAuthWorker.start({ JWT_SECRET, ...settings }, port);
  return worker;
}

function running(): EnterpriseAuthWorker {
  if (!worker) throw new Error('no Worker is running');
  return worker;
}

const signedForm = async () => assertionForm(await clientAssertion(key, 'robot-with-key', running().addresses.issuer));

const idJag = () => {
  const { issuer, url } = running().addresses;
  return idp.idJag({ sub: 'dana', aud: issuer, client_id: 'robot-with-key', resource: url, scope: 'chat.read' });
};

const ask = (form: Record<string, string>) => askForToken(running().addresses.tokenEndpoint, form);

beforeAll(async () => {
  key = await newClientKey();
  idp = await IdentityProvider.start({
    clients: [],
    people: [{ login: 'dana', sub: 'u-1', email: 'dana@acme.example' }],
  });
  const client = { grantTypes: ['client_credentials', JWT_BEARER], scope: 'chat.read chat.write' };
  authOptions = JSON.stringify({
    dcr: {
      clients: [
        { ...client, clientId: 'robot', clientSecret: SECRET, tokenEndpointAuthMethod: 'client_secret_basic' },
        {
          ...client,
          clientId: 'robot-with-key',
          tokenEndpointAuthMethod: 'private_key_jwt',
          jwks: { keys: [key.publicJwk] },
        },
      ],
    },
    assertionGrants: {
      issuers: [{ profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true, allowLoopback: true }],
    },
  });
  restoreWranglerToml = buildWorker({ JWT_SECRET, AUTH_OPTIONS: authOptions });
  await startWorker({ AUTH_OPTIONS: authOptions });
}, START_LIMIT_MS);

afterAll(async () => {
  await worker?.stop();
  await remote?.stop();
  await idp?.stop();
  restoreWranglerToml?.();
});

describe('a Worker with its own authorization server', () => {
  it('signs machines in with the official client, with a secret and with a key', async () => {
    const { url, issuer } = running().addresses;
    const withSecret = new ClientCredentialsProvider({ clientId: 'robot', clientSecret: SECRET });
    expect(await whoami(url, withSecret)).toMatchObject({ sub: 'client:robot', principal: 'machine' });

    const withKey = new StaticPrivateKeyJwtProvider({
      clientId: 'robot-with-key',
      jwtBearerAssertion: await clientAssertion(key, 'robot-with-key', issuer),
    });
    expect(await whoami(url, withKey)).toMatchObject({ sub: 'client:robot-with-key', principal: 'machine' });
  });

  it('takes a person from an ID-JAG, whose keys it reads from the provider', async () => {
    const token = await ask({ grant_type: JWT_BEARER, assertion: await idJag(), ...(await signedForm()) });
    expect(await whoami(running().addresses.url, token)).toMatchObject({ sub: 'dana', principal: 'person' });
  });

  ruleTest('1.7', 'names both extensions', async () => {
    const machine = await ask({ grant_type: 'client_credentials', ...(await signedForm()) });
    const extensions = { [MACHINES]: {}, [ENTERPRISE]: {} };
    expect(await announcedAt(running().addresses.url, accessTokenOf(machine))).toEqual([extensions, extensions]);
  });

  it('refuses in a fresh isolate what an earlier one has seen used, and keeps its tokens', async () => {
    const machineForm = { grant_type: 'client_credentials', ...(await signedForm()) };
    const machine = await ask(machineForm);
    const assertion = await idJag();
    expect((await ask({ grant_type: JWT_BEARER, assertion, ...(await signedForm()) })).status).toBe(200);

    await startWorker({ AUTH_OPTIONS: authOptions });
    expect(await ask(machineForm)).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    expect(await ask({ grant_type: JWT_BEARER, assertion, ...(await signedForm()) })).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect(await whoami(running().addresses.url, machine)).toMatchObject({ sub: 'client:robot-with-key' });
  }, 200_000);
});

describe('a Worker that signs in at another MCP server', () => {
  const gatewayTo = (server: McpServer, remoteAuth: object): string =>
    JSON.stringify({
      url: server.url,
      remoteAuth: { issuer: server.issuer, clientKey: key.privateJwk, ...remoteAuth },
      transportOptions: { protocolVersion: '2026-07-28', retryAttempts: 0 },
    });

  const seenAtRemote = (token?: TokenAnswer) => {
    const authProvider = token && { token: async () => accessTokenOf(token) };
    return withMcpClient(running().addresses.url, { authProvider }, (client) =>
      callTool<Caller>(client, 'remote.whoami'),
    );
  };

  beforeAll(async () => {
    remote = await startMcpServer(JSON.parse(authOptions) as object);
  }, START_LIMIT_MS);

  ruleTest(
    '4.1',
    'signs in as itself, with a key',
    async () => {
      const asItself = { mode: 'oauth', clientId: 'robot-with-key', scope: 'chat.read' };
      await startWorker({ AUTH_OPTIONS: '{"mode":"public"}', REMOTE_APP: gatewayTo(remote as McpServer, asItself) });
      expect(await seenAtRemote()).toMatchObject({ sub: 'client:robot-with-key', principal: 'machine' });
    },
    START_LIMIT_MS,
  );

  ruleTest(
    '4.2',
    'signs its people in as themselves',
    async () => {
      const server = remote as McpServer;
      const atIdp = { clientId: 'gateway', clientSecret: AT_IDP };
      idp.clients.set('gateway', {
        ...atIdp,
        redirectUris: ['http://127.0.0.1:*/oauth/provider/workforce/callback'],
        clientIdAt: { [server.issuer]: 'robot-with-key' },
      });
      idp.rules = [{ clientId: 'gateway', audience: server.issuer, resource: server.url, scopes: ['chat.read'] }];
      await startWorker({
        AUTH_OPTIONS: JSON.stringify({
          mode: 'remote',
          provider: idp.issuer,
          ...atIdp,
          scopes: ['openid', 'email', 'offline_access'],
          providerConfig: { id: 'workforce' },
          requireRegisteredClients: false,
        }),
        REMOTE_APP: gatewayTo(server, {
          mode: 'enterprise',
          idp: { issuer: idp.issuer, ...atIdp },
          clientId: 'robot-with-key',
          scope: 'chat.read',
        }),
      });
      idp.signedInAs = 'dana';
      const dana = await signInThroughProvider(running().addresses);
      expect(await seenAtRemote(dana)).toMatchObject({ sub: 'u-1', principal: 'person' });
    },
    START_LIMIT_MS,
  );
});
