/**
 * E2E: two instances of an MCP server behind one address, with one Redis. What one of them issued or used up holds at
 * the other, for machines (client credentials) and for people an identity provider names (ID-JAG). Needs Docker for the
 * testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { bytesToHex, randomBytes, randomUUID } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import {
  assertionForm,
  clientAssertion,
  newClientKey,
  type ClientKey,
} from '../../demo-e2e-enterprise-auth/e2e/support/client-keys';
import { callTool, withMcpClient, type Caller } from '../../demo-e2e-enterprise-auth/e2e/support/mcp-client';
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

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const AT_IDP = randomUUID();

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('two instances behind one address', () => {
  let redis: RedisContainerInfo;
  let idp: IdentityProvider;
  let key: ClientKey;
  let instances: McpServer[] = [];
  let gateways: McpServer[] = [];

  /** Two servers with one signing secret and one Redis, whose public address is that of the first. */
  async function startTwo(auth: object, env: Record<string, string> = {}): Promise<McpServer[]> {
    const tokenStorage = { redis: { url: redis.url, keyPrefix: `${randomUUID()}:` } };
    const shared = { JWT_SECRET: bytesToHex(randomBytes(32)), ...env };
    const first = await startMcpServer({ ...auth, tokenStorage }, shared);
    const publicAddress = { MCP_ISSUER: first.issuer, FRONTMCP_PUBLIC_URL: first.baseUrl };
    return [first, await startMcpServer({ ...auth, tokenStorage }, { ...shared, ...publicAddress })];
  }

  beforeAll(async () => {
    redis = await startRedisContainer();
    idp = await IdentityProvider.start({
      clients: [],
      people: [
        { login: 'dana', sub: 'u-1', email: 'dana@acme.example' },
        { login: 'gita', sub: 'u-2', email: 'gita@acme.example' },
      ],
    });
    key = await newClientKey();
    instances = await startTwo({
      dcr: {
        clients: [
          {
            clientId: 'robot',
            grantTypes: ['client_credentials', JWT_BEARER],
            tokenEndpointAuthMethod: 'private_key_jwt',
            jwks: { keys: [key.publicJwk] },
            scope: 'chat.read',
          },
        ],
      },
      assertionGrants: { issuers: [{ profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true }] },
    });
  }, 180000);

  afterAll(async () => {
    for (const server of [...gateways, ...instances]) await server.stop();
    await idp?.stop();
    await redis?.stop();
  });

  const signedForm = async () => assertionForm(await clientAssertion(key, 'robot', instances[0].issuer));

  /** Send a token request straight to one instance. */
  const askInstance = (server: McpServer, form: Record<string, string>) =>
    askForToken(`${server.baseUrl}/oauth/token`, form);

  const callAt = (server: McpServer, token: TokenAnswer, tool: string) =>
    withMcpClient(`${server.baseUrl}/mcp`, { authProvider: { token: async () => accessTokenOf(token) } }, (client) =>
      callTool<Caller>(client, tool),
    );

  const idJagFor = (sub: string) =>
    idp.idJag({
      sub,
      aud: instances[0].issuer,
      client_id: 'robot',
      resource: instances[0].url,
      scope: 'chat.read',
    });

  it('take the tokens of each other, of a machine and of a person', async () => {
    const [first, second] = instances;
    const machine = await askInstance(first, { grant_type: 'client_credentials', ...(await signedForm()) });
    expect(await callAt(second, machine, 'whoami')).toMatchObject({ sub: 'client:robot', principal: 'machine' });

    const redemption = { grant_type: JWT_BEARER, assertion: await idJagFor('dana'), ...(await signedForm()) };
    const person = await askInstance(second, redemption);
    expect(await callAt(first, person, 'whoami')).toMatchObject({ sub: 'dana', principal: 'person' });
  });

  it('take a client assertion once between them', async () => {
    const [first, second] = instances;
    const form = { grant_type: 'client_credentials', ...(await signedForm()) };
    expect((await askInstance(first, form)).status).toBe(200);
    expect(await askInstance(second, form)).toMatchObject({ status: 401, body: { error: 'invalid_client' } });

    const atOnce = { grant_type: 'client_credentials', ...(await signedForm()) };
    const answers = await Promise.all(instances.map((server) => askInstance(server, atOnce)));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401]);
  });

  it('take an ID-JAG once between them', async () => {
    const [first, second] = instances;
    const used = { grant_type: JWT_BEARER, assertion: await idJagFor('dana') };
    expect((await askInstance(first, { ...used, ...(await signedForm()) })).status).toBe(200);
    expect(await askInstance(second, { ...used, ...(await signedForm()) })).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });

    const atOnce = { grant_type: JWT_BEARER, assertion: await idJagFor('dana') };
    const answers = await Promise.all(
      instances.map(async (server) => askInstance(server, { ...atOnce, ...(await signedForm()) })),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
  });

  ruleTest('4.2', 'sign the people of each other in at another server, each as themselves', async () => {
    const [remote] = instances;
    idp.clients.set('gateway', {
      clientId: 'gateway',
      clientSecret: AT_IDP,
      redirectUris: ['http://localhost:*/oauth/provider/workforce/callback'],
      clientIdAt: { [remote.issuer]: 'robot' },
    });
    idp.rules = [{ clientId: 'gateway', audience: remote.issuer, resource: remote.url, scopes: ['chat.read'] }];
    const signsPeopleIn = {
      url: remote.url,
      remoteAuth: {
        mode: 'enterprise',
        idp: { issuer: idp.issuer, clientId: 'gateway', clientSecret: AT_IDP },
        issuer: remote.issuer,
        clientId: 'robot',
        clientKey: key.privateJwk,
        scope: 'chat.read',
      },
      transportOptions: { protocolVersion: '2026-07-28', retryAttempts: 0 },
    };
    gateways = await startTwo(
      {
        mode: 'remote',
        provider: idp.issuer,
        clientId: 'gateway',
        clientSecret: AT_IDP,
        scopes: ['openid', 'email', 'offline_access'],
        providerConfig: { id: 'workforce' },
        requireRegisteredClients: false,
      },
      { REMOTE_APP: JSON.stringify(signsPeopleIn) },
    );
    const [first, second] = gateways;
    idp.signedInAs = 'dana';
    const dana = await signInThroughProvider(first);
    idp.signedInAs = 'gita';
    const gita = await signInThroughProvider(first);
    expect(await callAt(second, dana, 'remote.whoami')).toMatchObject({ sub: 'u-1', principal: 'person' });
    expect(await callAt(second, gita, 'remote.whoami')).toMatchObject({ sub: 'u-2', principal: 'person' });
    expect(await callAt(first, dana, 'remote.whoami')).toMatchObject({ sub: 'u-1' });
  });
});
