/**
 * The OAuth client credentials extension: a machine signs in at FrontMCP's token endpoint with a secret or a key, and
 * the server sees the client itself, never a person.
 */
import {
  ClientCredentialsProvider,
  PrivateKeyJwtProvider,
  StaticPrivateKeyJwtProvider,
} from '@modelcontextprotocol/client';

import { randomUUID } from '@frontmcp/utils';

import { assertionForm, clientAssertion, newClientKey, type ClientKey } from './support/client-keys';
import { whoami } from './support/mcp-client';
import { askForToken, basic, claimsOf, startMcpServer, type McpServer } from './support/mcp-server';
import { ruleTest } from './support/rules';

const EXTENSION = 'io.modelcontextprotocol/oauth-client-credentials';
const GRANT = { grant_type: 'client_credentials' };
const SECRET = randomUUID();
/** Every character that means something in a form, a percent sequence that is not one, and non-ASCII letters. */
const AWKWARD_SECRETS = {
  form: `+ %/=&:?#${SECRET}`,
  percent: `100%41 %zz ${SECRET}`,
  letters: `pässword 秘密 ${SECRET}`,
};

let server: McpServer;
let ecKey: ClientKey;
let rsaKey: ClientKey;

const machine = (clientId: string, settings: object) => ({
  clientId,
  grantTypes: ['client_credentials'],
  scope: 'chat.read chat.write',
  ...settings,
});
const token = (form: Record<string, string | string[]>, headers?: Record<string, string>) =>
  askForToken(server.tokenEndpoint, { ...GRANT, ...form }, headers);

beforeAll(async () => {
  ecKey = await newClientKey('ES256');
  rsaKey = await newClientKey('RS256');
  const keyClient = (clientId: string, key: ClientKey) =>
    machine(clientId, { tokenEndpointAuthMethod: 'private_key_jwt', jwks: { keys: [key.publicJwk] } });
  server = await startMcpServer({
    dcr: {
      clients: [
        machine('robot', { clientSecret: SECRET, tokenEndpointAuthMethod: 'client_secret_basic' }),
        machine('reader', { clientSecret: SECRET, tokenEndpointAuthMethod: 'client_secret_basic', scope: 'chat.read' }),
        machine('poster', { clientSecret: SECRET, tokenEndpointAuthMethod: 'client_secret_post' }),
        keyClient('ec-robot', ecKey),
        keyClient('rsa-robot', rsaKey),
        ...Object.entries(AWKWARD_SECRETS).flatMap(([name, clientSecret]) => [
          machine(`basic-${name}`, { clientSecret, tokenEndpointAuthMethod: 'client_secret_basic' }),
          machine(`post-${name}`, { clientSecret, tokenEndpointAuthMethod: 'client_secret_post' }),
        ]),
        machine('team:robot/1', { clientSecret: SECRET, tokenEndpointAuthMethod: 'client_secret_basic' }),
        { clientId: 'desk', clientSecret: SECRET, redirectUris: ['http://127.0.0.1:5555/callback'] },
      ],
    },
  });
});

afterAll(() => server?.stop());

describe('machines with the official client', () => {
  const isRobot = (clientId: string, scopes = ['chat.read', 'chat.write']) => ({
    sub: `client:${clientId}`,
    clientId,
    principal: 'machine',
    scopes,
    tenant: null,
  });
  const withSecret = (clientId: string) =>
    new ClientCredentialsProvider({
      clientId,
      clientSecret: SECRET,
      expectedIssuer: server.issuer,
      scope: 'chat.read',
    });

  it('signs in with a secret', async () => {
    const provider = withSecret('robot');
    expect(await whoami(server.url, provider)).toEqual(isRobot('robot'));
    expect(provider.tokens()).not.toHaveProperty('refresh_token');
  });

  // The official client asks for every scope that the server publishes, whatever `scope` it was given
  ruleTest('scope', 'signs in as a client that may have fewer scopes than the server publishes', async () => {
    expect(await whoami(server.url, withSecret('reader'))).toEqual(isRobot('reader', ['chat.read']));
  });

  it.each([
    ['ec-robot', 'ES256', () => ecKey],
    ['rsa-robot', 'RS256', () => rsaKey],
  ])('signs in as %s with an %s key', async (clientId, algorithm, key) => {
    const provider = new PrivateKeyJwtProvider({
      clientId,
      privateKey: key().pem,
      algorithm,
      expectedIssuer: server.issuer,
    });
    expect(await whoami(server.url, provider)).toEqual(isRobot(clientId));
  });

  it('signs in with an assertion made elsewhere, which works once', async () => {
    const jwtBearerAssertion = await clientAssertion(ecKey, 'ec-robot', server.issuer);
    const provider = () =>
      new StaticPrivateKeyJwtProvider({ clientId: 'ec-robot', jwtBearerAssertion, expectedIssuer: server.issuer });
    expect(await whoami(server.url, provider())).toEqual(isRobot('ec-robot'));
    await expect(whoami(server.url, provider())).rejects.toThrow();
  });
});

describe('the token endpoint for machines', () => {
  it('publishes the grant, the ways to authenticate and the algorithms of assertions', () => {
    expect(server.metadata['grant_types_supported']).toContain('client_credentials');
    expect(server.metadata['token_endpoint_auth_methods_supported']).toEqual(
      expect.arrayContaining(['client_secret_basic', 'client_secret_post', 'private_key_jwt']),
    );
    expect(server.metadata['token_endpoint_auth_signing_alg_values_supported']).toContain('ES256');
  });

  it('issues a token for this server alone, with the scopes that were asked for', async () => {
    const answer = await token({
      client_id: 'poster',
      client_secret: SECRET,
      resource: server.url,
      scope: 'chat.read',
    });
    expect(answer).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'chat.read' } });
    expect(answer.body).not.toHaveProperty('refresh_token');
    expect(claimsOf(answer)).toMatchObject({ sub: 'client:poster', iss: server.issuer, aud: server.url });
  });

  it('answers a wrong secret, a client without the grant and another resource with their errors', async () => {
    const wrong = await token({}, basic('robot', 'wrong', false));
    const person = await token({}, basic('desk', SECRET, false));
    const elsewhere = await token({ resource: 'https://other.example.test/mcp' }, basic('robot', SECRET, false));
    expect(wrong).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    expect(person).toMatchObject({ status: 400, body: { error: 'unauthorized_client' } });
    expect(elsewhere).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
  });

  describe.each(Object.entries(AWKWARD_SECRETS))('a secret with awkward characters (%s)', (name, secret) => {
    it('works in the body', async () => {
      expect((await token({ client_id: `post-${name}`, client_secret: secret })).status).toBe(200);
    });

    it('works unencoded over Basic, as the official client sends it', async () => {
      expect((await token({}, basic(`basic-${name}`, secret, false))).status).toBe(200);
    });

    ruleTest('1.3', 'works form-encoded over Basic', async () => {
      expect((await token({}, basic(`basic-${name}`, secret, true))).status).toBe(200);
    });
  });

  ruleTest('1.3', 'takes a client id with a colon form-encoded over Basic', async () => {
    const answer = await token({}, basic('team:robot/1', SECRET, true));
    expect(answer.status).toBe(200);
    expect(claimsOf(answer)).toMatchObject({ sub: 'client:team:robot/1' });
  });

  it('takes an assertion whose only audience is the issuer, as a string or a list, with or without the new typ', async () => {
    const assertions = [
      await clientAssertion(ecKey, 'ec-robot', server.issuer),
      await clientAssertion(ecKey, 'ec-robot', [server.issuer]),
      await clientAssertion(ecKey, 'ec-robot', server.issuer, 'JWT'),
    ];
    for (const assertion of assertions) expect((await token(assertionForm(assertion))).status).toBe(200);
  });

  ruleTest('1.1', 'refuses an assertion for the token endpoint, or for a second audience', async () => {
    const audiences = [
      server.tokenEndpoint,
      [server.tokenEndpoint],
      [server.issuer, 'https://other.example.test'],
      `${server.issuer}/`,
    ];
    const assertions = await Promise.all(audiences.map((audience) => clientAssertion(ecKey, 'ec-robot', audience)));
    const answers = await Promise.all(assertions.map((assertion) => token(assertionForm(assertion))));
    expect(answers.map(({ body }) => body['error'])).toEqual(audiences.map(() => 'invalid_client'));
  });

  it('takes one way to authenticate for a machine', async () => {
    const secretTwice = await token({ client_secret: SECRET }, basic('robot', SECRET, false));
    const assertion = assertionForm(await clientAssertion(ecKey, 'ec-robot', server.issuer));
    const secretAndKey = await token({ client_id: 'ec-robot', client_secret: SECRET, ...assertion });
    for (const answer of [secretTwice, secretAndKey]) {
      expect(answer).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    }
  });

  ruleTest('1.4', 'takes one way to authenticate for every grant, and one client id', async () => {
    const twoWays = { client_id: 'desk', client_secret: SECRET };
    const code = { grant_type: 'authorization_code', code: 'x', redirect_uri: 'http://127.0.0.1:5555/callback' };
    const answers = [
      await token({ ...code, code_verifier: 'v'.repeat(43), ...twoWays }, basic('desk', SECRET, false)),
      await token({ grant_type: 'refresh_token', refresh_token: 'x', ...twoWays }, basic('desk', SECRET, false)),
      await token({ client_id: 'poster' }, basic('robot', SECRET, false)),
    ];
    expect(answers.map(({ body }) => body['error'])).toEqual(answers.map(() => 'invalid_request'));
  });

  ruleTest('1.5', 'refuses authorization_details, which it does not know', async () => {
    const asRobot = basic('robot', SECRET, false);
    const details = JSON.stringify([{ type: 'chat_read' }]);
    expect((await token({ authorization_details: details }, asRobot)).body['error']).toBe(
      'invalid_authorization_details',
    );
    expect((await token({ authorization_details: '{}' }, asRobot)).status).toBe(400);
    expect((await token({ authorization_details: '[]' }, asRobot)).status).toBe(200);
  });

  ruleTest('1.6', 'takes this server as the resource once or more, and nothing else', async () => {
    const asRobot = basic('robot', SECRET, false);
    expect((await token({ resource: [server.url, server.url] }, asRobot)).status).toBe(200);
    for (const resource of [[server.url, 'https://other.example.test/mcp'], `${server.url}#part`]) {
      expect((await token({ resource }, asRobot)).body['error']).toBe('invalid_target');
    }
  });
});
