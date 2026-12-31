/**
 * Running machine clients: replacing a secret or a key without a pause, tokens as short as a client needs, and machines
 * beside people of an identity provider.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { PrivateKeyJwtProvider } from '@modelcontextprotocol/client';
import type { JWK } from 'jose';

import { IdentityProvider } from '../src/idp';
import { assertionForm, clientAssertion, newClientKey, type ClientKey } from './support/client-keys';
import { whoami } from './support/mcp-client';
import { askForToken, claimsOf, freePort, startMcpServer, type McpServer } from './support/mcp-server';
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

async function serverWith(auth: object, env: Record<string, string> = {}, port?: number): Promise<McpServer> {
  running = await startMcpServer(auth, env, port);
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

  ruleTest('2.3', 'takes the new and the old key from the official client, which does not name its key', async () => {
    const keys = [await newClientKey(), await newClientKey()];
    const jwks = { keys: keys.map(({ publicJwk }) => publicJwk) };
    const server = await serverWith({
      dcr: { clients: [machine({ tokenEndpointAuthMethod: 'private_key_jwt', jwks })] },
    });
    for (const { pem } of keys) {
      const provider = new PrivateKeyJwtProvider({
        clientId: 'robot',
        privateKey: pem,
        algorithm: 'ES256',
        expectedIssuer: server.issuer,
      });
      expect(await whoami(server.url, provider)).toMatchObject({ sub: 'client:robot', principal: 'machine' });
    }
  });

  /** A server whose client publishes `keys.now` at its address, and how often that was read, also while it is busy. */
  async function publishingClient(scheme = 'http') {
    const keys = { now: [] as JWK[], reads: 0, busyUntil: undefined as string | undefined };
    keySet = createServer((_request, response) => {
      keys.reads += 1;
      if (keys.busyUntil) return void response.writeHead(503, { 'retry-after': keys.busyUntil }).end();
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: keys.now }));
    });
    await new Promise<void>((resolve) => keySet?.listen(0, '127.0.0.1', resolve));
    const jwksUri = `${scheme}://127.0.0.1:${(keySet.address() as AddressInfo).port}/jwks`;
    const server = await serverWith({
      dcr: { clients: [machine({ tokenEndpointAuthMethod: 'private_key_jwt', jwksUri })] },
    });
    const statusWithKey = async (key: ClientKey, minutesLater = 0) => {
      const issuedAt = new Date(Date.now() + minutesLater * 60_000);
      const assertion = assertionForm(await clientAssertion(key, 'robot', server.issuer, undefined, issuedAt));
      return (await askForToken(server.tokenEndpoint, { ...GRANT, ...assertion })).status;
    };
    return { keys, server, statusWithKey };
  }

  ruleTest('2.3', 'reads the keys of a client from its address, and again for a new key', async () => {
    const { keys, server, statusWithKey } = await publishingClient();
    const [first, second] = [await newClientKey(), await newClientKey()];
    keys.now = [first.publicJwk];
    expect(await statusWithKey(first)).toBe(200);
    expect(await statusWithKey(first)).toBe(200);
    expect(keys.reads).toBe(1);

    keys.now = [first.publicJwk, second.publicJwk];
    await server.aMinuteLater();
    expect(await statusWithKey(second)).toBe(200);
    expect(await statusWithKey(first)).toBe(200);
    expect(keys.reads).toBe(2);
  });

  it('reads the keys of a client from an address whose scheme is in capitals', async () => {
    const { keys, statusWithKey } = await publishingClient('HTTP');
    const key = await newClientKey();
    keys.now = [key.publicJwk];
    expect(await statusWithKey(key)).toBe(200);
    expect(keys.reads).toBe(1);
  });

  it('asks the address of a client no sooner than the date its Retry-After gives', async () => {
    const { keys, server, statusWithKey } = await publishingClient();
    const key = await newClientKey();
    keys.now = [key.publicJwk];
    keys.busyUntil = new Date(Date.now() + 100_000).toUTCString();
    expect(await statusWithKey(key)).toBe(401);
    expect(keys.reads).toBe(1);

    keys.busyUntil = undefined;
    await server.aMinuteLater();
    expect(await statusWithKey(key, 1)).toBe(401);
    expect(keys.reads).toBe(1);

    await server.aMinuteLater();
    expect(await statusWithKey(key, 2)).toBe(200);
    expect(keys.reads).toBe(2);
  });

  it.each<[string, (known: JWK) => JWK[]]>([
    ['an empty set', () => []],
    ['an answer larger than the server reads', (known) => [{ ...known, padding: 'x'.repeat(65 * 1024) }]],
  ])('takes no key any more that a client withdrew, once its address answers with %s', async (_answer, published) => {
    const { keys, server, statusWithKey } = await publishingClient();
    const [known, unknown] = [await newClientKey(), await newClientKey()];
    keys.now = [known.publicJwk];
    expect(await statusWithKey(known)).toBe(200);

    keys.now = published(known.publicJwk);
    // One step only: the assertions are made with the clock of this process and live a minute
    await server.aMinuteLater();
    expect(await statusWithKey(known)).toBe(200);
    expect(await statusWithKey(unknown)).toBe(401);
    expect(keys.reads).toBe(2);
    expect(await statusWithKey(known)).toBe(401);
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

it('starts as one of several instances only where all see which assertions were used', async () => {
  const { publicJwk } = await newClientKey();
  const auth = {
    dcr: { clients: [machine({ tokenEndpointAuthMethod: 'private_key_jwt', jwks: { keys: [publicJwk] } })] },
  };
  const severalInstances = { FRONTMCP_DEPLOYMENT_MODE: 'serverless', JWT_SECRET: randomUUID() };
  await expect(serverWith(auth, severalInstances)).rejects.toThrow('auth.clientAssertions.allowPerInstanceReplay');

  const accepted = await serverWith({ ...auth, clientAssertions: { allowPerInstanceReplay: true } }, severalInstances);
  expect(accepted.log()).toContain('once per instance');
}, 120_000);

it('lets a client use the apps its entry lists, and offers no sign-in page for another', async () => {
  const clientSecret = randomUUID();
  const listed = machine({ clientSecret, apps: ['Chat'] });
  const other = machine({ clientId: 'other-robot', clientSecret });
  const server = await serverWith({ dcr: { clients: [listed, other] }, incrementalAuth: { enabled: true } });
  const tokenOf = (client_id: string) =>
    askForToken(server.tokenEndpoint, { ...GRANT, client_id, client_secret: clientSecret });

  expect(await whoami(server.url, await tokenOf('robot'))).toMatchObject({ sub: 'client:robot', principal: 'machine' });
  await expect(whoami(server.url, await tokenOf('other-robot'))).rejects.toThrow('is not granted to this client');
});

ruleTest(
  '2.5',
  "ends a client's tokens with the client, and not with a secret that was replaced",
  async () => {
    const [clientSecret, nextSecret] = [randomUUID(), randomUUID()];
    const [env, port] = [{ JWT_SECRET: randomUUID() }, await freePort()];
    const restartWith = async (...clients: object[]) => {
      await running?.stop();
      return serverWith({ dcr: { clients } }, env, port);
    };
    const first = await restartWith(machine({ clientSecret }));
    const token = await askForToken(first.tokenEndpoint, { ...GRANT, client_id: 'robot', client_secret: clientSecret });
    expect(await whoami(first.url, token)).toMatchObject({ principal: 'machine' });

    const replaced = await restartWith(machine({ clientSecret: nextSecret }));
    expect(await whoami(replaced.url, token)).toMatchObject({ principal: 'machine' });

    const narrowed = await restartWith(machine({ clientSecret: nextSecret, scope: 'chat.write' }));
    await expect(whoami(narrowed.url, token)).rejects.toThrow();

    const removed = await restartWith(machine({ clientId: 'another', clientSecret: nextSecret }));
    await expect(whoami(removed.url, token)).rejects.toThrow();
    const answer = await fetch(removed.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${String(token.body['access_token'])}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'robot', version: '1.0.0' } },
      }),
    });
    expect(answer.status).toBe(401);
    expect(answer.headers.get('www-authenticate')).toContain('The client of this token was changed or removed');
  },
  120_000,
);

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
