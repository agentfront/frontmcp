/**
 * Assistants known by the URL of their client document that sign with a key of their own. ChatGPT names the token
 * endpoint in its client assertions, so the clients that `auth.clientAssertions` lists may do so; every other client
 * names the issuer. The sites of their documents are served on this machine under their real names.
 */
import { IdentityProvider } from '../src/idp';
import { assertionForm, clientAssertion, newClientKey, type ClientKey } from './support/client-keys';
import { startLocalSites, type LocalSites } from './support/local-sites';
import { whoami } from './support/mcp-client';
import { askForToken, startMcpServer, type McpServer, type TokenAnswer } from './support/mcp-server';
import { ruleTest } from './support/rules';
import { newSignIn, REDIRECT_URI, signInOnLoginPage } from './support/sign-in';

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client';
const OWN_ASSISTANT = 'https://assistant.example.test/oauth/client.json';
/** Clients that call themselves ChatGPT, below other addresses. */
const LOOK_ALIKES = [
  'https://chatgpt.com.example.test/oauth/client.json',
  'https://chatgpt-oauth.example.test/chatgpt.com/oauth/client.json',
  'https://chatgpt.com/share/oauth/client.json',
];
const OTHER_ENDPOINT = 'https://other.example.test/oauth/token';

const keys = new Map<string, ClientKey>();
const robotIds = ['robot', 'listed-robot'];
let sites: LocalSites;
let idp: IdentityProvider;
let server: McpServer;

function keyOf(clientId: string): ClientKey {
  const key = keys.get(clientId);
  if (!key) throw new Error(`${clientId} has no key`);
  return key;
}

function clientDocument(clientId: string): object {
  return {
    client_id: clientId,
    client_name: clientId === CLAUDE ? 'Claude' : 'ChatGPT',
    redirect_uris: [REDIRECT_URI],
    grant_types: ['authorization_code', JWT_BEARER],
    response_types: ['code'],
    token_endpoint_auth_method: 'private_key_jwt',
    jwks: { keys: [keyOf(clientId).publicJwk] },
  };
}

const startServer = (settings: object = {}) =>
  startMcpServer(
    {
      cimd: { enabled: true },
      dcr: {
        clients: robotIds.map((clientId) => ({
          clientId,
          grantTypes: ['client_credentials'],
          tokenEndpointAuthMethod: 'private_key_jwt',
          jwks: { keys: [keyOf(clientId).publicJwk] },
          scope: 'chat.read',
        })),
      },
      assertionGrants: { issuers: [{ profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true }] },
      ...settings,
    },
    sites.env,
  );

/** Redeem an ID-JAG for Dana as this client, with a client assertion for `audience`. */
async function redeemIdJag(at: McpServer, clientId: string, audience: string | string[], idJagAudience = at.issuer) {
  const claims = { sub: 'dana', aud: idJagAudience, client_id: clientId, resource: at.url, scope: 'chat.read' };
  return askForToken(at.tokenEndpoint, {
    grant_type: JWT_BEARER,
    assertion: await idp.idJag(claims),
    client_id: clientId,
    ...assertionForm(await clientAssertion(keyOf(clientId), clientId, audience, 'JWT')),
  });
}

async function machineToken(at: McpServer, clientId: string, audience: string): Promise<TokenAnswer> {
  const assertion = await clientAssertion(keyOf(clientId), clientId, audience);
  return askForToken(at.tokenEndpoint, { grant_type: 'client_credentials', ...assertionForm(assertion) });
}

const REFUSED = { status: 401, body: { error: 'invalid_client' } };

beforeAll(async () => {
  const clientIds = [CHATGPT, CLAUDE, OWN_ASSISTANT, ...LOOK_ALIKES];
  for (const clientId of [...clientIds, ...robotIds]) keys.set(clientId, await newClientKey('RS256'));
  sites = await startLocalSites(new Map(clientIds.map((clientId) => [clientId, clientDocument(clientId)])));
  idp = await IdentityProvider.start({ clients: [], people: [] });
  server = await startServer();
}, 60000);

afterAll(async () => {
  await server?.stop();
  await idp?.stop();
  await sites?.stop();
});

describe('assistants that sign with a key of their own', () => {
  it.each([
    ['ChatGPT', CHATGPT],
    ['Claude', CLAUDE],
  ])('serves %s when it names the token endpoint, or the issuer', async (_name, clientId) => {
    for (const audience of [server.tokenEndpoint, server.issuer]) {
      const redeemed = await redeemIdJag(server, clientId, audience);
      expect(await whoami(server.url, redeemed)).toMatchObject({ sub: 'dana', scopes: ['chat.read'] });

      const signIn = newSignIn(server, clientId);
      const assertion = assertionForm(await clientAssertion(keyOf(clientId), clientId, audience, 'JWT'));
      const signedIn = await signIn.redeem(await signInOnLoginPage(signIn.start, 'dana'), assertion);
      expect(await whoami(server.url, signedIn)).toMatchObject({ sub: 'dana' });
    }
  });

  ruleTest('1.1a', 'holds a client that only looks like ChatGPT to the issuer', async () => {
    for (const clientId of LOOK_ALIKES) {
      expect([clientId, await redeemIdJag(server, clientId, server.issuer)]).toMatchObject([clientId, { status: 200 }]);
      expect([clientId, await redeemIdJag(server, clientId, server.tokenEndpoint)]).toMatchObject([clientId, REFUSED]);
    }
  });

  it('takes the client id of ChatGPT only with its key', async () => {
    const [lookAlike] = LOOK_ALIKES;
    for (const audience of [server.tokenEndpoint, server.issuer]) {
      const assertion = await clientAssertion(keyOf(lookAlike), CHATGPT, audience, 'JWT');
      const answer = await askForToken(server.tokenEndpoint, {
        grant_type: JWT_BEARER,
        assertion: await idp.idJag({ sub: 'dana', aud: server.issuer, client_id: CHATGPT, resource: server.url }),
        client_id: CHATGPT,
        ...assertionForm(assertion),
      });
      expect(answer).toMatchObject(REFUSED);
    }
  });

  ruleTest('1.1a', 'takes the token endpoint from ChatGPT as the only audience', async () => {
    for (const second of [OTHER_ENDPOINT, server.issuer]) {
      const answer = await redeemIdJag(server, CHATGPT, [server.tokenEndpoint, second]);
      expect([second, answer]).toMatchObject([second, REFUSED]);
    }
  });

  it('takes no other token endpoint, and an ID-JAG for the issuer alone', async () => {
    expect(await redeemIdJag(server, CHATGPT, OTHER_ENDPOINT)).toMatchObject(REFUSED);
    expect(await redeemIdJag(server, CHATGPT, server.tokenEndpoint, server.tokenEndpoint)).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
  });

  ruleTest('1.1a', 'serves the clients the host lists instead of ChatGPT and Claude', async () => {
    const ownList = ['https://assistant.example.test/oauth/', 'listed-robot'];
    const own = await startServer({ clientAssertions: { tokenEndpointAudienceClients: ownList } });
    try {
      expect(await redeemIdJag(own, OWN_ASSISTANT, own.tokenEndpoint)).toMatchObject({ status: 200 });
      expect(await machineToken(own, 'listed-robot', own.tokenEndpoint)).toMatchObject({ status: 200 });
      expect(await machineToken(own, 'robot', own.tokenEndpoint)).toMatchObject(REFUSED);
      for (const clientId of [CHATGPT, CLAUDE]) {
        expect(await redeemIdJag(own, clientId, own.tokenEndpoint)).toMatchObject(REFUSED);
        expect(await redeemIdJag(own, clientId, own.issuer)).toMatchObject({ status: 200 });
      }
    } finally {
      await own.stop();
    }
  });
});
