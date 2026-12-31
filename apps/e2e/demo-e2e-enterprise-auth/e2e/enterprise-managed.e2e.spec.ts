/**
 * The enterprise-managed authorization extension on the server side: the identity provider decides who may use which
 * client with this server, and an ID-JAG it issued becomes a token for that person, without a sign-in here.
 */
import { randomUUID } from 'node:crypto';

import { CrossAppAccessProvider, discoverAndRequestJwtAuthGrant } from '@modelcontextprotocol/client';

import { IdentityProvider, type IdpFault, type IdpPerson } from '../src/idp';
import { assertionForm, clientAssertion, newClientKey, type ClientKey } from './support/client-keys';
import { whoami } from './support/mcp-client';
import { askForToken, basic, claimsOf, startMcpServer, type McpServer, type TokenAnswer } from './support/mcp-server';
import { ruleTest } from './support/rules';

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const ID_JAG_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
const TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:';
const SAML_ISSUER = 'https://saml.example.test/acme';
const IDP_SECRET = randomUUID();
const MCP_SECRET = randomUUID();

const PEOPLE: IdpPerson[] = [
  { login: 'dana@acme', sub: 'u-1', email: 'dana@acme.example', tenant: 'acme', acr: 'gold', amr: ['pwd', 'mfa'] },
  { login: 'dana@globex', sub: 'u-1', tenant: 'globex' },
  {
    login: 'agent-user',
    sub: 'u-2',
    tenant: 'acme',
    idJagClaims: { act: { sub: 'assistant-7', iss: 'https://a.example' } },
  },
  { login: 'eve', sub: 'u-3', tenant: 'acme' },
  {
    login: 'sam',
    sub: 'u-4',
    idJagClaims: {
      sub_id: { format: 'saml-nameid', issuer: SAML_ISSUER, nameid: 'sam@acme.example', sp_name_qualifier: 'mcp' },
    },
  },
];

let idp: IdentityProvider;
let server: McpServer;
let clientKey: ClientKey;

const mcpClient = (clientId: string, settings: object) => ({
  clientId,
  grantTypes: [JWT_BEARER],
  scope: 'chat.read chat.write',
  ...settings,
});

/** Everyone may read and write through the desktop client, except Eve. */
function allowEveryoneAt(audience: string): void {
  const people = PEOPLE.map(({ login }) => login).filter((login) => login !== 'eve');
  idp.rules = [{ clientId: 'desk', audience, people, scopes: ['chat.read'] }];
}

/** Exchange a subject token at the identity provider; without one, the ID token of someone who just signed in. */
async function idJagFor(login: string, form: Record<string, string> = {}, at = server): Promise<TokenAnswer> {
  return askForToken(
    idp.tokenEndpoint,
    {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: `${TOKEN_TYPE}id-jag`,
      audience: at.issuer,
      resource: at.url,
      subject_token: form['subject_token'] ?? (await idp.signIn('desk', login)).idToken,
      subject_token_type: `${TOKEN_TYPE}id_token`,
      ...form,
    },
    basic('desk', IDP_SECRET, true),
  );
}

const redeem = (assertion: unknown, form: Record<string, string> = {}, at = server) =>
  askForToken(
    at.tokenEndpoint,
    { grant_type: JWT_BEARER, assertion: String(assertion), ...form },
    basic('desk-at-mcp', MCP_SECRET, false),
  );

/** Sign in at the identity provider and redeem the ID-JAG at the MCP server. */
async function tokenFor(login: string, at = server): Promise<TokenAnswer> {
  return redeem((await idJagFor(login, {}, at)).body['access_token'], {}, at);
}

const callerOf = (answer: TokenAnswer) => whoami(server.url, answer);

beforeAll(async () => {
  clientKey = await newClientKey();
  idp = await IdentityProvider.start({
    clients: [{ clientId: 'desk', clientSecret: IDP_SECRET, clientIdAt: {} }],
    people: PEOPLE,
  });
  server = await startMcpServer({
    dcr: {
      clients: [
        mcpClient('desk-at-mcp', { clientSecret: MCP_SECRET, tokenEndpointAuthMethod: 'client_secret_basic' }),
        mcpClient('desk-with-key', {
          tokenEndpointAuthMethod: 'private_key_jwt',
          jwks: { keys: [clientKey.publicJwk] },
        }),
      ],
    },
    assertionGrants: {
      issuers: [
        { profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true, tenants: ['acme', 'globex'] },
      ],
    },
  });
  idp.clients.set('desk', {
    clientId: 'desk',
    clientSecret: IDP_SECRET,
    clientIdAt: { [server.issuer]: 'desk-at-mcp' },
  });
  allowEveryoneAt(server.issuer);
});

beforeEach(() => idp.clearFaults());

afterAll(async () => {
  await server?.stop();
  await idp?.stop();
});

describe('a person of the enterprise', () => {
  const dana = { sub: 'u-1', clientId: 'desk-at-mcp', principal: 'person', scopes: ['chat.read'], tenant: 'acme' };

  /** The official client: it asks for the ID-JAG itself and redeems it. */
  const officialClient = (idToken: string) =>
    new CrossAppAccessProvider({
      assertion: async ({ authorizationServerUrl, resourceUrl, scope, fetchFn }) => {
        const grant = await discoverAndRequestJwtAuthGrant({
          idpUrl: idp.issuer,
          audience: authorizationServerUrl,
          resource: resourceUrl,
          idToken,
          clientId: 'desk',
          clientSecret: IDP_SECRET,
          scope,
          fetchFn,
        });
        return grant.jwtAuthGrant;
      },
      clientId: 'desk-at-mcp',
      clientSecret: MCP_SECRET,
      expectedIssuer: server.issuer,
    });

  it('is announced with the grant and its profile', () => {
    expect(server.metadata['grant_types_supported']).toContain(JWT_BEARER);
    expect(server.metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_PROFILE]);
  });

  it('calls the server through the official client, with the scopes the provider allows', async () => {
    const { idToken } = await idp.signIn('desk', 'dana@acme');
    expect(await whoami(server.url, officialClient(idToken))).toEqual(dana);
  });

  it('gets no token when the provider refuses them', async () => {
    const { idToken } = await idp.signIn('desk', 'eve');
    await expect(whoami(server.url, officialClient(idToken))).rejects.toThrow(/invalid_target/);
  });

  it('is the same person after a refresh token or a SAML assertion', async () => {
    const { refreshToken = '' } = await idp.signIn('desk', 'dana@acme');
    const subjects = [
      { subject_token: refreshToken, subject_token_type: `${TOKEN_TYPE}refresh_token` },
      { subject_token: idp.samlAssertion('desk', 'dana@acme'), subject_token_type: `${TOKEN_TYPE}saml2` },
    ];
    for (const subject of subjects) {
      const token = await redeem((await idJagFor('dana@acme', subject)).body['access_token']);
      expect(await callerOf(token)).toEqual(dana);
    }
  });

  it('keeps their own tenant when another tenant has a person with the same subject', async () => {
    expect(await callerOf(await tokenFor('dana@globex'))).toMatchObject({ sub: 'u-1', tenant: 'globex' });
  });

  it('comes through a client that authenticates with a key', async () => {
    const { body } = await idJagFor('dana@acme');
    const assertion = await idp.idJag({
      sub: 'u-1',
      aud: server.issuer,
      client_id: 'desk-with-key',
      scope: 'chat.read',
    });
    const key = assertionForm(await clientAssertion(clientKey, 'desk-with-key', server.issuer));
    const ask = (grant: unknown) =>
      askForToken(server.tokenEndpoint, { grant_type: JWT_BEARER, assertion: String(grant), ...key });

    expect((await ask(assertion)).status).toBe(200);
    // This one names the other client
    expect((await ask(body['access_token'])).status).toBeGreaterThanOrEqual(400);
  });

  ruleTest('3.4', 'has the actor in the token, and is still the person', async () => {
    const token = await tokenFor('agent-user');
    expect(claimsOf(token)).toMatchObject({ act: { sub: 'assistant-7', iss: 'https://a.example' } });
    expect(await callerOf(token)).toMatchObject({ sub: 'u-2', principal: 'person' });
  });

  ruleTest('3.5', 'has how and when they signed in at the provider in the token', async () => {
    expect(claimsOf(await tokenFor('dana@acme'))).toMatchObject({
      acr: 'gold',
      amr: ['pwd', 'mfa'],
      auth_time: expect.any(Number),
    });
  });
});

describe('an ID-JAG at the token endpoint', () => {
  it('becomes a token for this server alone, without a refresh token', async () => {
    const token = await tokenFor('dana@acme');
    expect(token).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'chat.read' } });
    expect(token.body).not.toHaveProperty('refresh_token');
    expect(claimsOf(token)).toMatchObject({ iss: server.issuer, aud: server.url });
  });

  ruleTest('3.1', 'is answered with the resource that was granted', async () => {
    expect((await tokenFor('dana@acme')).body['resource']).toEqual(server.url);
  });

  it('works once', async () => {
    const { body } = await idJagFor('dana@acme');
    expect((await redeem(body['access_token'])).status).toBe(200);
    expect(await redeem(body['access_token'])).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it.each<IdpFault>(['wrong-issuer', 'wrong-audience', 'wrong-client', 'wrong-type', 'wrong-key', 'expired'])(
    'is refused with the fault %s',
    async (fault) => {
      idp.fault('token', fault, 1);
      expect(await tokenFor('dana@acme')).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    },
  );

  it('is refused for another resource', async () => {
    idp.fault('token', 'wrong-resource', 1);
    const { status, body } = await tokenFor('dana@acme');
    expect(status).toBe(400);
    expect(['invalid_grant', 'invalid_target']).toContain(body['error']);
  });
});

describe('the keys of the provider', () => {
  it('are still known while the provider is down', async () => {
    const { body } = await idJagFor('dana@acme');
    expect((await tokenFor('dana@acme')).status).toBe(200);
    await idp.stop();
    try {
      expect((await redeem(body['access_token'])).status).toBe(200);
    } finally {
      await idp.listen();
    }
  });

  it('are read again after a rotation, once half a minute has passed', async () => {
    await idp.rotateKeys();
    await server.aMinuteLater();
    expect((await tokenFor('dana@acme')).status).toBe(200);
  });
});

describe('people whom SAML names', () => {
  ruleTest('3.2', 'are the users of this server that their full NameID belongs to', async () => {
    const samlServer = await startMcpServer(
      {
        dcr: {
          clients: [
            mcpClient('desk-at-mcp', { clientSecret: MCP_SECRET, tokenEndpointAuthMethod: 'client_secret_basic' }),
          ],
        },
        assertionGrants: {
          issuers: [
            { profile: 'id-jag', id: 'workforce', issuer: idp.issuer, discovery: true, samlIssuer: SAML_ISSUER },
          ],
        },
      },
      { SAML_PEOPLE: JSON.stringify({ 'sam@acme.example|mcp': 'local-sam' }) },
    );
    try {
      idp.clients.get('desk')!.clientIdAt = { [samlServer.issuer]: 'desk-at-mcp', [server.issuer]: 'desk-at-mcp' };
      allowEveryoneAt(samlServer.issuer);
      expect(claimsOf(await tokenFor('sam', samlServer))).toMatchObject({ sub: 'local-sam' });
    } finally {
      allowEveryoneAt(server.issuer);
      await samlServer.stop();
    }
  });
});
