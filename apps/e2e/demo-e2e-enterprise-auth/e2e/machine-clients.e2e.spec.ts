/**
 * Running machine clients: replacing a secret or a key without a pause, tokens as short as a client needs, and machines
 * beside people of an identity provider.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { JWK } from 'jose';

import { IdentityProvider } from '../src/idp';
import { assertionForm, clientAssertion, newClientKey, type ClientKey } from './support/client-keys';
import { whoami } from './support/mcp-client';
import { askForToken, claimsOf, startMcpServer, type McpServer } from './support/mcp-server';
import { ruleTest } from './support/rules';
import { signInThroughProvider } from './support/sign-in';

const GRANT = { grant_type: 'client_credentials' };
const machine = (settings: object) => ({
  clientId: 'robot',
  grantTypes: ['client_credentials'],
  tokenEndpointAuthMethod: 'client_secret_post',
  scope: 'chat.read',
  ...settings,
});

let running: McpServer | undefined;
let keySet: Server | undefined;
let idp: IdentityProvider | undefined;

afterEach(async () => {
  await running?.stop();
  await idp?.stop();
  await new Promise((resolve) => (keySet ? keySet.close(resolve) : resolve(undefined)));
  running = idp = keySet = undefined;
});

async function serverWith(auth: object): Promise<McpServer> {
  running = await startMcpServer(auth);
  return running;
}

describe('replacing what a client signs in with', () => {
  const statusWith = async (server: McpServer, secret: string) =>
    (await askForToken(server.tokenEndpoint, { ...GRANT, client_id: 'robot', client_secret: secret })).status;

  ruleTest('2.2', 'takes the new and the old secret of a client, and no other', async () => {
    const [next, old] = [randomUUID(), randomUUID()];
    const server = await serverWith({ dcr: { clients: [machine({ clientSecret: [next, old] })] } });
    expect(await statusWith(server, next)).toBe(200);
    expect(await statusWith(server, old)).toBe(200);
    expect(await statusWith(server, randomUUID())).toBe(401);
  });

  ruleTest('2.3', 'reads the keys of a client from its address, and again for a new key', async () => {
    let published: JWK[] = [];
    let reads = 0;
    keySet = createServer((_request, response) => {
      reads += 1;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: published }));
    });
    await new Promise<void>((resolve) => keySet?.listen(0, '127.0.0.1', resolve));
    const jwksUri = `http://127.0.0.1:${(keySet.address() as AddressInfo).port}/jwks`;
    const [first, second] = [await newClientKey(), await newClientKey()];
    const server = await serverWith({
      dcr: { clients: [machine({ tokenEndpointAuthMethod: 'private_key_jwt', jwksUri })] },
    });
    const statusWithKey = async (key: ClientKey) => {
      const assertion = assertionForm(await clientAssertion(key, 'robot', server.issuer));
      return (await askForToken(server.tokenEndpoint, { ...GRANT, ...assertion })).status;
    };

    published = [first.publicJwk];
    expect(await statusWithKey(first)).toBe(200);
    expect(await statusWithKey(first)).toBe(200);
    expect(reads).toBe(1);

    published = [first.publicJwk, second.publicJwk];
    await server.aMinuteLater();
    expect(await statusWithKey(second)).toBe(200);
    expect(await statusWithKey(first)).toBe(200);
    expect(reads).toBe(2);
  });
});

ruleTest('2.4', 'gives a client tokens that live as long as it says', async () => {
  const clientSecret = randomUUID();
  const server = await serverWith({ dcr: { clients: [machine({ clientSecret, accessTokenTtlSeconds: 120 })] } });
  const answer = await askForToken(server.tokenEndpoint, { ...GRANT, client_id: 'robot', client_secret: clientSecret });
  const { exp = 0, iat = 0 } = claimsOf(answer);
  expect(answer.body['expires_in']).toBe(120);
  expect(exp - iat).toBe(120);
});

ruleTest('2.1', 'signs machines in beside the people of a provider, who stay people whatever it says', async () => {
  const [providerSecret, clientSecret] = [randomUUID(), randomUUID()];
  idp = await IdentityProvider.start({
    clients: [
      {
        clientId: 'mcp-server',
        clientSecret: providerSecret,
        redirectUris: ['http://localhost:*/oauth/provider/workforce/callback'],
      },
    ],
    people: [
      { login: 'dana', sub: 'u-1', email: 'dana@acme.example' },
      {
        login: 'gita',
        sub: 'u-2',
        email: 'gita@acme.example',
        signInClaims: { gty: 'client_credentials', client_id: 'robot', idtyp: 'app', scope: 'chat.write' },
      },
      { login: 'eli', sub: 'client:robot', email: 'eli@acme.example' },
    ],
  });
  idp.signedInAs = 'dana';
  const server = await serverWith({
    mode: 'remote',
    provider: idp.issuer,
    clientId: 'mcp-server',
    clientSecret: providerSecret,
    scopes: ['openid', 'email'],
    providerConfig: { id: 'workforce' },
    requireRegisteredClients: false,
    clientCredentials: true,
    dcr: { clients: [machine({ clientSecret, scope: 'openid chat.read' })] },
  });
  const form = { ...GRANT, client_id: 'robot', client_secret: clientSecret };
  const person = await whoami(server.url, await signInThroughProvider(server));
  const robot = await whoami(server.url, await askForToken(server.tokenEndpoint, form));
  expect(person).toMatchObject({ principal: 'person' });
  expect(robot).toMatchObject({ sub: 'client:robot', principal: 'machine', scopes: ['openid'] });

  idp.signedInAs = 'gita';
  const claimsToBeOne = await whoami(server.url, await signInThroughProvider(server));
  expect(claimsToBeOne).toMatchObject({ principal: 'person', clientId: 'desk-app' });
  expect(claimsToBeOne.scopes).not.toContain('chat.write');
  idp.signedInAs = 'eli';
  await expect(signInThroughProvider(server)).rejects.toThrow();
});
