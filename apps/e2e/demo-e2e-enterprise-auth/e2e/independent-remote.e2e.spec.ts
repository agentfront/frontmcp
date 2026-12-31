/**
 * A gateway and a remote that is not FrontMCP: its MCP server is the official SDK's, its authorization server verifies
 * with `jose`, and they and the identity provider have an origin each. What the gateway sends is read as it arrived.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IdentityProvider } from '../src/idp';
import { newClientKey, type ClientKey } from './support/client-keys';
import { callTool, withMcpClient } from './support/mcp-client';
import { ENTERPRISE, MACHINES } from './support/mcp-request';
import { accessTokenOf, askForToken, startMcpServer, type McpServer, type TokenAnswer } from './support/mcp-server';
import { RemotePeer, type PeerCaller } from './support/remote-peer';
import { ruleTest } from './support/rules';
import { signInThroughProvider } from './support/sign-in';

const SECRET = randomUUID();
const AT_IDP = randomUUID();
const CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const FROM_ROBOT = { sub: 'client:robot', scopes: ['chat.read'] };

let idp: IdentityProvider;
let peer: RemotePeer;
let key: ClientKey;
let gateway: McpServer | undefined;

interface GatewayOptions {
  auth?: object;
  protocolVersion?: string;
  env?: Record<string, string>;
}

/** Start the gateway of one test, whose only remote is the peer. */
async function startGateway(
  remoteAuth: object,
  { auth, protocolVersion, env }: GatewayOptions = {},
): Promise<McpServer> {
  await gateway?.stop();
  gateway = undefined;
  gateway = await startMcpServer(auth ?? { mode: 'public' }, {
    REMOTE_APP: JSON.stringify({
      url: peer.url,
      remoteAuth: { issuer: peer.issuer, scope: 'chat.read', ...remoteAuth },
      transportOptions: { protocolVersion: protocolVersion ?? '2026-07-28', retryAttempts: 0 },
    }),
    ...env,
  });
  return gateway;
}

const robotWith = (credential: object) => ({ mode: 'oauth', clientId: 'robot', ...credential });
const withSecret = robotWith({ clientSecret: SECRET });
const withKey = () => robotWith({ clientKey: key.privateJwk });

/** Whether anything the peer was sent has the secret in it, as it is or as part of HTTP Basic. */
function peerSawSecret(): boolean {
  const sent = JSON.stringify(peer.sent);
  const forms = [SECRET, Buffer.from(`robot:${SECRET}`).toString('base64')];
  return forms.some((form) => sent.includes(form));
}

const use = <T>(server: McpServer, token: TokenAnswer | undefined, run: Parameters<typeof withMcpClient<T>>[2]) => {
  const authProvider = token && { token: async () => accessTokenOf(token) };
  return withMcpClient<T>(server.url, { authProvider }, run);
};
const call = <T = PeerCaller>(server: McpServer, token?: TokenAnswer, tool = 'whoami') =>
  use(server, token, (client) => callTool<T>(client, `remote.${tool}`));

/** What the remote answers to a gateway that starts with these options and calls it once. */
const seenFrom = async (remoteAuth: object, options?: GatewayOptions) => call(await startGateway(remoteAuth, options));

beforeAll(async () => {
  key = await newClientKey();
  idp = await IdentityProvider.start({
    clients: [],
    people: [
      { login: 'dana@acme', sub: 'u-1', email: 'dana@acme.example', tenant: 'acme' },
      { login: 'gita@acme', sub: 'u-2', email: 'gita@acme.example', tenant: 'acme' },
      { login: 'dana@globex', sub: 'u-1', email: 'dana@globex.example', tenant: 'globex' },
    ],
  });
  peer = await RemotePeer.start(idp);
  peer.clients.set('robot', { secret: SECRET, jwks: { keys: [key.publicJwk] }, scopes: ['chat.read'] });
});

beforeEach(() => {
  peer.tokenPath = '/token';
  peer.publish();
  idp.clearFaults();
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
});

afterAll(async () => {
  await peer?.stop();
  await idp?.stop();
});

describe('finding the authorization server of a remote', () => {
  const ELSEWHERE = '/about/this-resource';
  const RESOURCE_METADATA = '/.well-known/oauth-protected-resource';
  /** Without `issuer`, the gateway takes the server that the remote names on its own origin. */
  const discovering = { ...withSecret, issuer: undefined };

  /** Have the resource metadata at this address of the remote's origin alone. */
  function moveResourceMetadata(path: string): string {
    peer.documents.delete(`${peer.mcpOrigin}${RESOURCE_METADATA}/mcp`);
    peer.documents.set(`${peer.mcpOrigin}${path}`, peer.resourceMetadata);
    return `${peer.mcpOrigin}${path}`;
  }

  beforeEach(() => peer.publish({ sharesOrigin: true, issuerPath: '/sign-in' }));

  ruleTest('6.2', 'reads the resource metadata where the challenge says', async () => {
    const address = moveResourceMetadata(ELSEWHERE);
    peer.challenge = `Basic realm="a, \\"b\\"", Bearer error="invalid_token", resource_metadata="${address}", scope="chat.read"`;
    expect(await seenFrom(discovering)).toMatchObject(FROM_ROBOT);
  });

  it('[6.2] does not follow a challenge to another origin', async () => {
    const address = `${peer.asOrigin}${ELSEWHERE}`;
    peer.challenge = `Bearer resource_metadata="${address}"`;
    peer.documents.set(address, peer.resourceMetadata);
    expect(await seenFrom(discovering)).toMatchObject(FROM_ROBOT);
    expect(peer.asked()).not.toContain(address);
  });

  it('[6.2] falls back from the path form of the resource metadata to the root form', async () => {
    moveResourceMetadata(RESOURCE_METADATA);
    expect(await seenFrom(discovering)).toMatchObject(FROM_ROBOT);
  });

  ruleTest('6.2', 'asks an issuer with a path at three addresses, in this order, and nowhere else', async () => {
    peer.publish({ issuerPath: '/tenant-1' });
    peer.documents.clear();
    const addresses = [
      `${peer.asOrigin}/.well-known/oauth-authorization-server/tenant-1`,
      `${peer.asOrigin}/.well-known/openid-configuration/tenant-1`,
      `${peer.asOrigin}/tenant-1/.well-known/openid-configuration`,
    ];
    peer.documents.set(addresses[2], peer.metadata());
    expect(await seenFrom(withSecret)).toMatchObject(FROM_ROBOT);
    const asked = peer.asked().filter((address) => address.startsWith(peer.asOrigin));
    expect(asked.slice(0, 3)).toEqual(addresses);
    expect(new Set(asked).size).toBe(3);
  });

  ruleTest('6.2', 'takes no metadata whose issuer differs by a slash', async () => {
    peer.publish({ metadata: { issuer: `${peer.asOrigin}/` } });
    await expect(seenFrom(withSecret)).rejects.toThrow();
    expect(peer.tokenRequests()).toEqual([]);
    expect(peerSawSecret()).toBe(false);
    peer.publish();
    expect(await seenFrom(withSecret)).toMatchObject(FROM_ROBOT);
  });
});

describe('how a client authenticates', () => {
  ruleTest('6.3', 'sends no secret to a server that takes signed assertions only', async () => {
    peer.publish({ metadata: { token_endpoint_auth_methods_supported: ['private_key_jwt'] } });
    await expect(seenFrom(withSecret)).rejects.toThrow();
    expect(peer.tokenRequests()).toEqual([]);
    expect(peerSawSecret()).toBe(false);
    peer.publish();
    expect(await seenFrom(withSecret)).toMatchObject(FROM_ROBOT);
  });

  it('[6.3] sends the secret in the body when the server takes it there only', async () => {
    peer.publish({ metadata: { token_endpoint_auth_methods_supported: ['client_secret_post'] } });
    expect(await seenFrom(withSecret)).toMatchObject(FROM_ROBOT);
  });

  ruleTest('6.1', 'uses the method that is configured', async () => {
    expect(await seenFrom({ ...withSecret, tokenEndpointAuthMethod: 'client_secret_post' })).toMatchObject(FROM_ROBOT);
    expect(peer.tokenRequests().map((form) => form.get('client_secret'))).toEqual([SECRET]);
  });

  ruleTest('6.3 and 4.1', 'signs only with an algorithm that the server lists', async () => {
    peer.publish({ metadata: { token_endpoint_auth_signing_alg_values_supported: ['RS256'] } });
    await expect(seenFrom(withKey())).rejects.toThrow();
    expect(peer.tokenRequests()).toEqual([]);
    peer.publish();
    expect(await seenFrom(withKey())).toMatchObject(FROM_ROBOT);
  });

  const signedBy = (claims?: object) => ({ REMOTE_SIGNER: JSON.stringify({ key: key.privateJwk, claims }) });

  ruleTest('6.1', 'has its assertions signed by a function', async () => {
    expect(await seenFrom(robotWith({}), { env: signedBy() })).toMatchObject(FROM_ROBOT);
  });

  ruleTest('6.1', 'does not send an assertion that says something else than it asked for', async () => {
    for (const claims of [{ aud: [peer.issuer, 'https://other.example.test'] }, { sub: 'other' }, { jti: 'same' }]) {
      await expect(seenFrom(robotWith({}), { env: signedBy(claims) })).rejects.toThrow();
    }
    expect(peer.tokenRequests()).toEqual([]);
    expect(await seenFrom(robotWith({}), { env: signedBy() })).toMatchObject(FROM_ROBOT);
  });
});

describe('a call that the remote refuses', () => {
  /** The tool calls that arrived, and the token requests that were made for them, once the gateway is signed in. */
  async function refusedCall(toolAnswer: RemotePeer['toolAnswer']) {
    const server = await startGateway(withKey());
    await call(server);
    peer.toolAnswer = toolAnswer;
    const before = { calls: peer.messages('tools/call').length, tokens: peer.tokenRequests().length };
    await expect(call(server)).rejects.toThrow();
    return {
      calls: peer.messages('tools/call').length - before.calls,
      tokens: peer.tokenRequests().slice(before.tokens),
    };
  }

  ruleTest('6.4 and 4.1', 'is repeated once with a new token after a 401, and not after a second one', async () => {
    const { calls, tokens } = await refusedCall({ status: 401, headers: { 'www-authenticate': 'Bearer' } });
    expect([calls, tokens.length]).toEqual([2, 1]);
    const assertions = peer.tokenRequests().map((form) => form.get('client_assertion'));
    expect(new Set(assertions).size).toBe(assertions.length);
  });

  ruleTest('6.4 and 4.1', 'is not repeated after a 403, whatever scope that asks for', async () => {
    const challenge = 'Bearer error="insufficient_scope", scope="chat.read chat.write"';
    const refused = await refusedCall({ status: 403, headers: { 'www-authenticate': challenge } });
    expect(refused).toEqual({ calls: 1, tokens: [] });
  });

  it('[6.4] is not made when the authorization server denies the scope', async () => {
    await expect(seenFrom({ ...withSecret, scope: 'chat.write' })).rejects.toThrow();
    expect(peer.messages('tools/call')).toEqual([]);
    expect(new Set(peer.tokenRequests().map((form) => form.get('scope')))).toEqual(new Set(['chat.write']));
  });
});

describe('the capabilities a gateway declares', () => {
  /** The extensions in each message of the kind that declares them. */
  const declared = (method: string, read: (params: Record<string, unknown>) => unknown) =>
    peer.messages(method).map(({ params }) => (read(params ?? {}) as { extensions?: object } | undefined)?.extensions);

  ruleTest('6.6', 'are in every request on 2026-07-28', async () => {
    await seenFrom(withSecret);
    // The ping that asks for the remote's challenge is no request of the connection
    const messages = peer.messages().filter(({ method }) => method !== 'ping');
    const seen = messages.map(({ params }) => {
      const meta = params?.['_meta'] as Record<string, { extensions?: object }> | undefined;
      return meta?.[CAPABILITIES_META]?.extensions;
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(() => ({ [MACHINES]: {}, 'io.modelcontextprotocol/tasks': {} })));
  });

  ruleTest('6.6', 'are in initialize before that', async () => {
    await seenFrom(withSecret, { protocolVersion: 'legacy' });
    const seen = declared('initialize', (params) => params['capabilities']);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(() => ({ [MACHINES]: {} })));
  });
});

describe('people of several tenants at one remote', () => {
  let server: McpServer;

  const startForPeople = (auth: object = {}, env: Record<string, string> = {}) =>
    startGateway(
      {
        mode: 'enterprise',
        idp: { issuer: idp.issuer, clientId: 'gateway', clientSecret: AT_IDP },
        clientId: 'robot',
        clientKey: key.privateJwk,
      },
      {
        auth: {
          mode: 'remote',
          provider: idp.issuer,
          clientId: 'gateway',
          clientSecret: AT_IDP,
          scopes: ['openid', 'email', 'offline_access'],
          providerConfig: { id: 'workforce', forwardClaims: ['tenant'] },
          requireRegisteredClients: false,
          tenant: 'tenant',
          ...auth,
        },
        env,
      },
    );

  async function signIn(login: string): Promise<TokenAnswer> {
    idp.signedInAs = login;
    return signInThroughProvider(server);
  }

  const allow = (people?: string[]) => {
    idp.rules = [{ clientId: 'gateway', audience: peer.issuer, resource: peer.url, people, scopes: ['chat.read'] }];
  };

  beforeEach(() => {
    idp.clients.set('gateway', {
      clientId: 'gateway',
      clientSecret: AT_IDP,
      redirectUris: ['http://localhost:*/oauth/provider/workforce/callback'],
      clientIdAt: { [peer.issuer]: 'robot' },
    });
    allow();
    peer.toolsOf = ({ sub, tenant }) => (sub === 'u-1' ? [`report-of-${tenant}`] : []);
  });

  ruleTest('6.5', 'nobody is signed in for a start or a health check', async () => {
    server = await startForPeople();
    expect((await fetch(`${server.baseUrl}/healthz`)).status).toBe(200);
    await fetch(`${server.baseUrl}/readyz`);
    expect([peer.messages(), peer.tokenRequests()]).toEqual([[], []]);
  });

  ruleTest('6.5', 'each has their own identity, list and tools, also with one subject in two tenants', async () => {
    server = await startForPeople();
    const [danaAtAcme, gita, danaAtGlobex] = [
      await signIn('dana@acme'),
      await signIn('gita@acme'),
      await signIn('dana@globex'),
    ];
    const everyone = [danaAtAcme, gita, danaAtGlobex, danaAtAcme, gita, danaAtGlobex];
    const [atAcme, ofGita, atGlobex] = [
      { sub: 'u-1', tenant: 'acme' },
      { sub: 'u-2', tenant: 'acme' },
      { sub: 'u-1', tenant: 'globex' },
    ];
    const callers = await Promise.all(everyone.map((token) => call(server, token)));
    expect(callers).toMatchObject([atAcme, ofGita, atGlobex, atAcme, ofGita, atGlobex]);

    const remoteTools = (token: TokenAnswer) =>
      use(server, token, async (client) => {
        const { tools } = await client.listTools();
        return tools.map(({ name }) => name).filter((name) => name.startsWith('remote.'));
      });
    const lists = await Promise.all(everyone.slice(0, 3).map(remoteTools));
    expect(lists.map((names) => names.sort())).toEqual([
      ['remote.report-of-acme', 'remote.whoami'],
      ['remote.whoami'],
      ['remote.report-of-globex', 'remote.whoami'],
    ]);
    expect(await call(server, danaAtAcme, 'report-of-acme')).toEqual({ done: 'report-of-acme' });
    await expect(call(server, gita, 'report-of-acme')).rejects.toThrow();
    await expect(call(server, danaAtGlobex, 'report-of-acme')).rejects.toThrow();
  });

  ruleTest('6.5', 'only the token of the remote reaches the remote', async () => {
    server = await startForPeople();
    const dana = await signIn('dana@acme');
    await call(server, dana);
    const toMcp = peer.sent.filter(({ url }) => url === peer.url);
    const bearers = toMcp.flatMap(({ headers }) => headers.authorization ?? []);
    expect(bearers.length).toBeGreaterThan(0);
    for (const bearer of bearers) expect(peer.tokens.has(bearer.replace('Bearer ', ''))).toBe(true);
    // Whatever else is a JWT belongs to the gateway, the provider or the authorization server
    expect(JSON.stringify(toMcp)).not.toMatch(/eyJ[\w-]+\.eyJ/);
    expect(JSON.stringify([peer.sent, idp.requests])).not.toContain(accessTokenOf(dana));
  });

  ruleTest('6.5', 'a renewal that ends after the sign-out brings nothing back', async () => {
    server = await startForPeople();
    const dana = await signIn('dana@acme');
    await call(server, dana);
    await server.aMinuteLater();
    await server.aMinuteLater();

    const { reached, release } = idp.hold('token');
    const renewing = call(server, dana).then(
      () => 'answered',
      () => 'refused',
    );
    await reached;
    await use(server, dana, (client) => callTool(client, 'sign-out'));
    const callsBefore = peer.messages('tools/call').length;
    release();
    expect(await renewing).toBe('refused');
    await expect(call(server, dana)).rejects.toThrow(/sign in again/i);
    expect(peer.messages('tools/call')).toHaveLength(callsBefore);
  });

  it('a tool of the remote runs only after the hooks that cover it, also when the remote was too busy to list it', async () => {
    server = await startForPeople({}, { GUARD_TOOLS: 'yes' });
    for (let busyLists = 0; busyLists < 6; busyLists++) {
      const dana = await signIn('dana@acme');
      peer.busyToolLists = busyLists;
      await expect(call(server, dana)).rejects.toThrow();
    }
    expect(peer.messages('tools/list').length).toBeGreaterThan(6);
    expect(peer.messages('tools/call')).toEqual([]);

    // Without the guard, such a call is answered as soon as the remote lists its tools
    server = await startForPeople();
    peer.busyToolLists = 1;
    expect(await call(server, await signIn('dana@acme'))).toMatchObject({ sub: 'u-1', tenant: 'acme' });
  });

  it('the remote signs people in again after its token endpoint moved, without a restart', async () => {
    server = await startForPeople();
    const dana = await signIn('dana@acme');
    await call(server, dana);
    peer.tokenPath = '/v2/token';
    peer.publish();
    await server.aMinuteLater();
    await server.aMinuteLater();

    await expect(call(server, dana)).rejects.toThrow();
    await server.aMinuteLater();
    expect(await call(server, dana)).toMatchObject({ sub: 'u-1', tenant: 'acme' });
  });

  it('a sign-in goes on with the token that replaces it, and not with the old one', async () => {
    server = await startForPeople();
    const dana = await signIn('dana@acme');
    await call(server, dana);
    const renewed = await askForToken(server.tokenEndpoint, {
      grant_type: 'refresh_token',
      refresh_token: String(dana.body['refresh_token']),
      client_id: 'desk-app',
    });

    expect(await call(server, renewed)).toMatchObject({ sub: 'u-1', tenant: 'acme' });
    await expect(call(server, dana)).rejects.toThrow(/sign in again/i);
  });

  it('a sign-in that subjectToken no longer proves ends at once, though the token there still lives', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'enterprise-auth-'));
    const file = join(directory, 'subject-token');
    try {
      const { idToken } = await idp.signIn('gateway', 'dana@acme');
      await writeFile(file, idToken);
      server = await startForPeople({}, { SUBJECT_TOKEN_FILE: file });
      const dana = await signIn('dana@acme');
      expect(await call(server, dana)).toMatchObject({ sub: 'u-1', tenant: 'acme' });

      const callsBefore = peer.messages('tools/call').length;
      await writeFile(file, '');
      await expect(call(server, dana)).rejects.toThrow(/sign in again/i);
      expect(peer.messages('tools/call')).toHaveLength(callsBefore);

      await writeFile(file, idToken);
      expect(await call(server, dana)).toMatchObject({ sub: 'u-1', tenant: 'acme' });
      expect(peer.tokenRequests()).toHaveLength(2);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  ruleTest('6.5', 'a denial stops where it was given', async () => {
    server = await startForPeople();
    const [dana, gita] = [await signIn('dana@acme'), await signIn('gita@acme')];
    allow(['gita@acme']);
    await expect(call(server, dana)).rejects.toThrow();
    expect([peer.tokenRequests(), peer.messages('tools/call')]).toEqual([[], []]);

    peer.tokenError = 'access_denied';
    await expect(call(server, gita)).rejects.toThrow();
    expect(peer.tokenRequests()).toHaveLength(1);
    expect(peer.messages('tools/call')).toEqual([]);
  });

  ruleTest('6.5', 'no person, an ended sign-in and a revoked one are told apart', async () => {
    const robot = {
      clientId: 'gateway-robot',
      clientSecret: randomUUID(),
      tokenEndpointAuthMethod: 'client_secret_post',
      grantTypes: ['client_credentials'],
      scope: 'openid',
    };
    server = await startForPeople({ clientCredentials: true, dcr: { clients: [robot] } });
    const [dana, gita] = [await signIn('dana@acme'), await signIn('gita@acme')];
    const machine = await askForToken(server.tokenEndpoint, {
      grant_type: 'client_credentials',
      client_id: robot.clientId,
      client_secret: robot.clientSecret,
    });
    await use(server, gita, (client) => callTool(client, 'sign-out'));
    idp.rules = [{ clientId: 'gateway', audience: peer.issuer, scopes: [], refuse: 'login_required' }];

    const failures: string[] = [];
    for (const token of [machine, dana, gita]) {
      failures.push(await call(server, token).then(String, (error: Error) => error.message));
    }
    expect(new Set(failures).size).toBe(3);
    expect(failures[1]).toMatch(/sign in again/i);
    expect([peer.tokenRequests(), peer.messages('tools/call')]).toEqual([[], []]);
  });
});
