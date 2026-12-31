/**
 * A server with a remote app that people sign in at as themselves, driven as clients reach it: each person signs in
 * through the identity provider, and then lists and calls over HTTP.
 */
import 'reflect-metadata';

import { deriveAuthorizationId } from '@frontmcp/auth';

import {
  codeOf,
  enterpriseAuth,
  EnterpriseWorld,
  IDP,
  REMOTE,
  type Person,
} from '../../__test-utils__/helpers/enterprise-remote.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  postForm,
  redirectParams,
  runProviderCallback,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import type { AppRemoteInstance } from '../../app/instances/app.remote.instance';
import { findPersonResource, findPersonTool, personEntriesOf } from '../../app/person-entries.utils';
import type { LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import {
  App,
  Plugin,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../common';
import type { RemoteEnterpriseAuthConfig } from '../../common/metadata/app.metadata';
import { HealthService } from '../../health/health.service';
import { PromptHook, ResourceHook, ToolHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb } from '../../transport/web-fetch-handler';
import { buildPersistentWebStandardMcp } from '../../transport/web-standard-mcp';

@Tool({ name: 'desk_tool', inputSchema: {} })
class DeskTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@Resource({ name: 'desk', uri: 'desk://one' })
class DeskResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'desk' }] };
  }
}

@Prompt({ name: 'desk_prompt', arguments: [] })
class DeskPrompt extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

@App({ id: 'desk', name: 'desk', tools: [DeskTool], resources: [DeskResource], prompts: [DeskPrompt] })
class DeskApp {}

const hooksRun: string[] = [];
const elsewhere = { appliesTo: 'uncovered-apps' } as const;

/** A plugin of one app whose hooks also run for the entries of the others. */
@Plugin({ name: 'guard' })
class GuardPlugin {
  @ToolHook.Will('checkSurface', elsewhere)
  async toolWillCheckSurface() {
    hooksRun.push('Will checkSurface');
  }

  @ToolHook.Will('findTool', elsewhere)
  async toolWillFindTool() {
    hooksRun.push('Will findTool');
  }

  @ToolHook.Did('findTool', elsewhere)
  async toolDidFindTool() {
    hooksRun.push('Did findTool');
  }

  @ToolHook.Will('execute', elsewhere)
  async toolWillExecute() {
    hooksRun.push('Will execute');
  }

  @PromptHook.Will('findPrompt', elsewhere)
  async promptWillFindPrompt() {
    hooksRun.push('Will findPrompt');
  }

  @PromptHook.Did('findPrompt', elsewhere)
  async promptDidFindPrompt() {
    hooksRun.push('Did findPrompt');
  }

  @PromptHook.Will('execute', elsewhere)
  async promptWillExecute() {
    hooksRun.push('Will execute');
  }

  @ResourceHook.Will('findResource', elsewhere)
  async resourceWillFindResource() {
    hooksRun.push('Will findResource');
  }

  @ResourceHook.Did('findResource', elsewhere)
  async resourceDidFindResource() {
    hooksRun.push('Did findResource');
  }

  @ResourceHook.Will('execute', elsewhere)
  async resourceWillExecute() {
    hooksRun.push('Will execute');
  }
}

@App({ id: 'desk', name: 'desk', tools: [DeskTool], plugins: [GuardPlugin] })
class GuardedApp {}

const HOST = 'desk.example.com';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const ada: Person = { sub: 'ada' };
const grace: Person = { sub: 'grace' };

let world: EnterpriseWorld;
const servers: TestFetchServer[] = [];

beforeEach(() => {
  world = new EnterpriseWorld();
  hooksRun.length = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(world.fetch);
});

afterEach(async () => {
  await disposeServers(servers.splice(0));
  jest.restoreAllMocks();
  expect(world.mixUps).toEqual([]);
});

const appOf = ({ instance }: TestFetchServer) =>
  (instance.getScopes()[0] as Scope).apps.getApps().find(({ id }) => id === 'mail') as AppRemoteInstance;

type RemoteAuth = Partial<RemoteEnterpriseAuthConfig>;
const mail = (remoteAuth: RemoteAuth = {}) =>
  App.remote(REMOTE, { name: 'mail', remoteAuth: enterpriseAuth(remoteAuth) });

async function serverWith(
  apps: FrontMcpConfigInput['apps'] = [DeskApp, mail()],
  auth: Record<string, unknown> = {},
): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps,
    auth: {
      mode: 'remote',
      provider: IDP,
      clientId: 'gateway',
      providerConfig: { id: 'idp', discoveryEnabled: false, jwks: await world.publicKeys() },
      ...auth,
    } as FrontMcpConfigInput['auth'],
  });
  servers.push(server);
  return server;
}

/** Signs a person in through the identity provider, in a browser of their own. */
async function signIn({ handler, instance }: TestFetchServer, person: Person) {
  const browser = new CookieJar();
  const registration = await handler(
    new Request(`http://${HOST}/oauth/register`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    }),
  );
  const clientId = String(((await registration.json()) as Record<string, unknown>)['client_id']);
  const path = authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'state' });
  const state = redirectParams(await httpGet(handler, path, HOST, {}, browser)).get('state') ?? '';
  const scope = instance.getScopes()[0] as Scope;
  const page = await runProviderCallback(scope, 'idp', { code: codeOf(person), state }, HOST, undefined, browser);
  const code = redirectParams(await approveClient(scope, page, HOST, browser)).get('code') ?? '';
  const { body } = await exchangeCode(handler, { code, clientId, redirectUri: REDIRECT_URI }, HOST);
  return { clientId, token: String(body['access_token']), refreshToken: String(body['refresh_token']) };
}

function clientOf({ handler }: TestFetchServer, { token }: { token: string }) {
  const send = async (method: string, params: Record<string, unknown> = {}) => {
    const options = { headers: { host: HOST, authorization: `Bearer ${token}` } };
    const { message } = await rpc20260728(handler, method, params, options);
    return message as { result?: Record<string, never>; error?: { code: number; message: string } };
  };
  const names = async (method: string, key: string) =>
    ((await send(method)).result?.[key] as Array<{ name: string }> | undefined)?.map(({ name }) => name).sort();
  return {
    send,
    tools: () => names('tools/list', 'tools'),
    resources: () => names('resources/list', 'resources'),
    templates: () => names('resources/templates/list', 'resourceTemplates'),
    prompts: () => names('prompts/list', 'prompts'),
    text: async (method: string, params: Record<string, unknown>) => {
      const { result, error } = await send(method, params);
      const found = JSON.stringify(result ?? error);
      return /[a-z]+ reads [^"\\]+/.exec(found)?.[0] ?? found;
    },
  };
}

/** A session of a client that keeps one, with a call of the remote's tool and its end. */
async function openSession({ instance }: TestFetchServer, sessionId: string, token: string) {
  const scope = instance.getScopes()[0] as Scope;
  const persistent = await buildPersistentWebStandardMcp(scope, { sessionId });
  const send = async (method: string, message?: Record<string, unknown>) => {
    const headers = {
      host: HOST,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'mcp-session-id': sessionId,
    };
    const body = message && JSON.stringify({ jsonrpc: '2.0', id: 1, ...message });
    const request = new Request(`http://${HOST}/`, { method, headers, body });
    return (await runHttpRequestFlowWeb(scope, request, { persistent }))?.text();
  };
  const clientInfo = { name: 'spec', version: '1' };
  await send('POST', { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } });
  const params = { name: 'mail.whoami', arguments: {} };
  return {
    call: async () => expect(await send('POST', { method: 'tools/call', params })).toContain('ada reads whoami'),
    end: () => send('DELETE'),
  };
}

const vaultOf = ({ instance }: TestFetchServer) =>
  ((instance.getScopes()[0] as Scope).auth as LocalPrimaryAuth).orchestratedTokenStore;

describe('a remote app that signs in the person who calls', () => {
  it('shows and answers each person their own, beside what the server itself has', async () => {
    const server = await serverWith();
    expect(world.sent).toEqual([]);
    const [a, g] = [clientOf(server, await signIn(server, ada)), clientOf(server, await signIn(server, grace))];

    await expect(Promise.all([a.tools(), g.tools()])).resolves.toEqual([
      ['desk_tool', 'mail.only-ada', 'mail.whoami'],
      ['desk_tool', 'mail.only-grace', 'mail.whoami'],
    ]);
    await expect(Promise.all([a.resources(), g.resources()])).resolves.toEqual([
      ['desk', 'mail.inbox-ada'],
      ['desk', 'mail.inbox-grace'],
    ]);
    await expect(Promise.all([a.templates(), g.templates()])).resolves.toEqual([
      ['mail.mails-ada'],
      ['mail.mails-grace'],
    ]);
    await expect(Promise.all([a.prompts(), g.prompts()])).resolves.toEqual([
      ['desk_prompt', 'mail.greet-ada'],
      ['desk_prompt', 'mail.greet-grace'],
    ]);

    await expect(a.text('tools/call', { name: 'mail.whoami', arguments: {} })).resolves.toBe('ada reads whoami');
    await expect(g.text('tools/call', { name: 'mail.whoami', arguments: {} })).resolves.toBe('grace reads whoami');
    await expect(a.text('resources/read', { uri: 'mail://ada/inbox' })).resolves.toBe('ada reads mail://ada/inbox');
    await expect(g.text('resources/read', { uri: 'mail://grace/mails/7' })).resolves.toBe(
      'grace reads mail://grace/mails/7',
    );
    await expect(a.text('prompts/get', { name: 'mail.greet-ada' })).resolves.toBe('ada reads greet-ada');
    expect([world.issuedTo(ada), world.issuedTo(grace)]).toEqual([1, 1]);
  });

  it("answers another person's entries as unknown, before the remote hears of the call", async () => {
    const server = await serverWith();
    const [a, g] = [clientOf(server, await signIn(server, ada)), clientOf(server, await signIn(server, grace))];
    await Promise.all([a.tools(), g.tools()]);
    world.sent.length = 0;

    const unknown = await g.send('tools/call', { name: 'mail.nothing', arguments: {} });
    const others = await g.send('tools/call', { name: 'mail.only-ada', arguments: {} });
    expect(others.error?.code).toBe(-32602);
    expect(others.error?.message).toBe(unknown.error?.message.replace('nothing', 'only-ada'));
    expect((await g.send('resources/read', { uri: 'mail://ada/inbox' })).error).toBeDefined();
    expect((await g.send('resources/read', { uri: 'mail://ada/mails/7' })).error).toBeDefined();
    expect((await g.send('prompts/get', { name: 'mail.greet-ada' })).error).toBeDefined();
    expect(world.sent.filter((request) => request.includes('call') || request.includes('read'))).toEqual([]);
  });

  it('never puts a listed entry where others would find it', async () => {
    const server = await serverWith();
    await clientOf(server, await signIn(server, ada)).tools();
    const scope = server.instance.getScopes()[0] as Scope;
    const shared = [scope.tools.getTools(true), scope.resources.getResources(), scope.prompts.getPrompts(true)];
    expect(shared.flat().filter(({ name }) => name.startsWith('mail'))).toEqual([]);
  });

  it('leaves the remote out of the lists when the sign-in there fails, and says so to a call', async () => {
    const server = await serverWith();
    const a = clientOf(server, await signIn(server, ada));
    world.idpRefuses = 'login_required';

    await expect(a.tools()).resolves.toEqual(['desk_tool']);
    await expect(a.resources()).resolves.toEqual(['desk']);
    await expect(a.prompts()).resolves.toEqual(['desk_prompt']);
    for (const [method, params] of [
      ['tools/call', { name: 'mail.whoami', arguments: {} }],
      ['prompts/get', { name: 'mail.greet-ada' }],
      ['resources/read', { uri: 'mail://ada/inbox' }],
    ] as const) {
      const answer = JSON.stringify(await a.send(method, params));
      expect(answer).toContain('sign in again to this server');
      expect(answer).not.toContain('secret-detail');
    }
    await expect(a.send('tools/call', { name: 'other.tool', arguments: {} })).resolves.toMatchObject({
      error: { code: -32602 },
    });
  });

  it('does not sign a person in at an app their token was not granted', async () => {
    const server = await serverWith();
    const { token } = await signIn(server, ada);
    const user = decodeJwtPayload(token);
    const principal = { kind: 'person', sub: 'ada' };
    const granted = (apps: string[]) =>
      ({ token, user: { ...user, authorized_apps: apps }, expiresAt: user['exp'], extra: { principal } }) as never;
    const scope = server.instance.getScopes()[0] as Scope;

    await expect(personEntriesOf(scope, granted(['desk']))).resolves.toEqual({ tools: [], resources: [], prompts: [] });
    await expect(findPersonTool(scope, 'mail.whoami', granted(['desk']))).resolves.toBeUndefined();
    await expect(findPersonResource(scope, 'mail://ada/inbox', granted(['desk']))).resolves.toBeUndefined();
    expect(world.sent).toEqual([]);
    await expect(findPersonTool(scope, 'mail.whoami', granted(['desk', 'mail']))).resolves.toBeDefined();
  });

  it('exchanges the renewed ID token once that of the sign-in has ended', async () => {
    world.idTokenSeconds = 10;
    const server = await serverWith();
    const signedIn = await signIn(server, ada);
    await expect(clientOf(server, signedIn).tools()).resolves.toContain('mail.only-ada');
    expect(world.forms.idp[0].get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:id_token');
    const kept = await vaultOf(server).getIdToken?.(deriveAuthorizationId(signedIn.token), 'idp');
    expect(world.forms.idp[0].get('subject_token')).toBe(kept);
  });

  it('exchanges the refresh token of a provider that renews without an ID token', async () => {
    world.idTokenSeconds = 10;
    world.renewsIdToken = false;
    const server = await serverWith();
    await expect(clientOf(server, await signIn(server, ada)).tools()).resolves.toContain('mail.only-ada');
    expect(world.forms.idp[0].get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:refresh_token');
  });

  it('goes on with the renewed token of a client, and no longer with the one before', async () => {
    const server = await serverWith();
    const signedIn = await signIn(server, ada);
    await clientOf(server, signedIn).tools();
    const form = { grant_type: 'refresh_token', refresh_token: signedIn.refreshToken, client_id: signedIn.clientId };
    const answer = (await (await postForm(server.handler, '/oauth/token', form, HOST)).json()) as Record<
      string,
      string
    >;

    await expect(clientOf(server, { token: answer['access_token'] }).tools()).resolves.toContain('mail.only-ada');
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('is never reached by a person whose sign-in this server no longer keeps', async () => {
    const server = await serverWith();
    const signedIn = await signIn(server, ada);
    const a = clientOf(server, signedIn);
    await a.tools();
    await vaultOf(server).deleteTokens(deriveAuthorizationId(signedIn.token), 'idp');
    world.sent.length = 0;

    await expect(a.tools()).resolves.toEqual(['desk_tool']);
    await expect(a.text('tools/call', { name: 'mail.whoami', arguments: {} })).resolves.toContain('sign in again');
    expect(world.sent.filter((request) => request !== 'remote DELETE ada')).toEqual([]);
  });

  it('holds a call of one to the headers its schema mirrors, and is no part of the health of the server', async () => {
    world.toolSchema = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } };
    const server = await serverWith();
    const { token } = await signIn(server, ada);
    const called = (region: string) =>
      rpc20260728(
        server.handler,
        'tools/call',
        { name: 'mail.whoami', arguments: { region: 'eu' } },
        { headers: { host: HOST, authorization: `Bearer ${token}`, 'mcp-param-region': region } },
      );
    await expect(called('eu')).resolves.toMatchObject({ status: 200, message: { result: expect.anything() } });
    await expect(called('us')).resolves.toMatchObject({ status: 400, message: { error: expect.anything() } });

    const health = new HealthService({} as never, {} as never);
    const scope = server.instance.getScopes()[0] as Scope;
    const before = health.getProbeCount();
    health.autoDiscoverProbes({ apps: scope.apps } as never);
    expect(health.getProbeCount()).toBe(before);
  });

  describe('whose lists could not be read a moment ago', () => {
    /** Lets the app fail for the next `times` requests for its lists. */
    const failNext = (server: TestFetchServer, times: number) => {
      const entriesFor = jest.spyOn(appOf(server), 'entriesFor');
      for (let time = 0; time < times; time++) entriesFor.mockRejectedValueOnce(new Error('it did not answer'));
    };

    it('compares the headers of a call with its arguments when the call finds the tool', async () => {
      world.toolSchema = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } };
      const server = await serverWith();
      const { token } = await signIn(server, ada);
      const called = (headers: Record<string, string>) => {
        failNext(server, 1);
        const params = { name: 'mail.whoami', arguments: { region: 'eu' } };
        return rpc20260728(server.handler, 'tools/call', params, {
          headers: { host: HOST, authorization: `Bearer ${token}`, ...headers },
        });
      };
      const mismatch = { status: 400, message: { error: { code: -32020 } } };

      await expect(called({ 'mcp-param-region': 'us' })).resolves.toMatchObject(mismatch);
      await expect(called({})).resolves.toMatchObject(mismatch);
      expect(world.sent).not.toContain('remote tools/call ada');
      await expect(called({ 'mcp-param-region': 'eu' })).resolves.toMatchObject({
        status: 200,
        message: { result: { content: [{ text: 'ada reads whoami' }] } },
      });
    });

    it.each([
      ['prompts/get', { name: 'mail.greet-ada' }, ['findPrompt']],
      ['resources/read', { uri: 'mail://ada/inbox' }, ['findResource']],
    ])('answers %s with what the last lookup finds, after every hook for it', async (method, params, [stage]) => {
      const server = await serverWith([GuardedApp, mail()]);
      const a = clientOf(server, await signIn(server, ada));
      failNext(server, 1);

      await expect(a.text(method, params)).resolves.toMatch(/^ada reads /);
      expect(hooksRun).toEqual([`Will ${stage}`, `Did ${stage}`, 'Will execute']);
    });

    it('runs a tool only after every hook for it, and leaves one that is found too late to the next call', async () => {
      const server = await serverWith([GuardedApp, mail()]);
      const outcomes: boolean[] = [];
      for (let times = 0; times < 6; times++) {
        const a = clientOf(server, await signIn(server, ada));
        hooksRun.length = 0;
        world.sent.length = 0;
        failNext(server, times);

        await a.text('tools/call', { name: 'mail.whoami', arguments: {} });
        jest.mocked(appOf(server).entriesFor).mockRestore();
        const hasRun = world.sent.includes('remote tools/call ada');
        if (hasRun) expect(hooksRun).toEqual(['Will checkSurface', 'Will findTool', 'Did findTool', 'Will execute']);
        else expect(hooksRun).not.toContain('Will execute');
        outcomes.push(hasRun);
      }
      expect(outcomes).toEqual([true, true, true, false, false, false]);
    });
  });

  it('forgets the token there when the client session that used it last ends', async () => {
    const server = await serverWith();
    const { token } = await signIn(server, ada);
    const [first, second] = await Promise.all(['a', 'b'].map((id) => openSession(server, id.repeat(64), token)));
    await first.call();
    await second.call();
    expect(world.issuedTo(ada)).toBe(1);

    await first.end();
    await second.call();
    expect(world.issuedTo(ada)).toBe(1);
    await second.end();
    await (await openSession(server, 'c'.repeat(64), token)).call();
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('lists anew for each person after refreshCapabilities()', async () => {
    const server = await serverWith();
    const [a, g] = [await signIn(server, ada), await signIn(server, grace)].map((person) => clientOf(server, person));
    const listed = () => world.sent.filter((request) => request.startsWith('remote tools/list')).sort();
    await Promise.all([a.tools(), g.tools()]);
    await Promise.all([a.tools(), g.tools()]);
    expect(listed()).toEqual(['remote tools/list ada', 'remote tools/list grace']);

    await appOf(server).refreshCapabilities();
    await Promise.all([a.tools(), g.tools()]);
    expect(listed()).toHaveLength(4);
  });

  it('is what keeps the ID token of a sign-in: a server without such an app keeps none', async () => {
    for (const [apps, kept] of [
      [[DeskApp, mail()], expect.any(String)],
      [[DeskApp], null],
      [[DeskApp, mail({ subjectToken: () => undefined })], null],
    ] as const) {
      const server = await serverWith([...apps]);
      const { token } = await signIn(server, ada);
      const vault = vaultOf(server);
      await expect(vault.getIdToken?.(deriveAuthorizationId(token), 'idp')).resolves.toEqual(kept);
      await expect(vault.hasTokens(deriveAuthorizationId(token), 'idp')).resolves.toBe(true);
    }
  });
});

describe('the start of a server with such an app', () => {
  it.each([
    ['signs nobody in', { mode: 'public' }],
    ['takes the tokens of another server', { mode: 'transparent', provider: IDP, expectedAudience: 'desk' }],
  ])('fails when the server %s', async (_case, auth) => {
    await expect(serverWith([DeskApp, mail()], auth)).rejects.toThrow('auth.mode "local" or "remote"');
  });

  it.each([
    ['another provider', { idp: { issuer: 'https://other.example', clientId: 'gateway', clientSecret: 's' } }],
    ['another client', { idp: { issuer: IDP, clientId: 'other', clientSecret: 's' } }],
  ])('fails when idp is %s than people sign in through', async (_case, remoteAuth) => {
    await expect(serverWith([DeskApp, mail(remoteAuth)])).rejects.toThrow(
      'remoteAuth.idp must be the provider of auth',
    );
  });

  it.each([
    [
      'remoteAuth.idp',
      { idp: { issuer: IDP, clientId: 'gateway' } },
      'it needs one of clientSecret, clientKey and signClientAssertion',
    ],
    ['remoteAuth.idp.issuer', { idp: { issuer: 'http://idp.example', clientId: 'g', clientSecret: 's' } }, 'https URL'],
    ['remoteAuth.issuer', { issuer: 'http://as.example' }, 'https URL'],
    ['remoteAuth', { clientSecret: undefined }, 'https URL of its metadata document'],
    ['remoteAuth', { clientSecret: undefined, clientId: 'https:x' }, 'https URL of its metadata document'],
    ['remoteAuth', { clientSecret: undefined, clientId: 'https://desk.example' }, 'https URL of its metadata document'],
    ['remoteAuth.subjectToken', { subjectToken: 'token' }, 'must be a function'],
  ])('names %s when it cannot be used', async (field, remoteAuth, reason) => {
    const started = serverWith([DeskApp, mail(remoteAuth as RemoteAuth)]);
    await expect(started).rejects.toThrow(field);
    await expect(started).rejects.toThrow(reason);
  });

  it('fails for a single remote entry, which is loaded without a person', async () => {
    const remoteTool = Tool.remote(REMOTE, 'whoami', { remoteAuth: enterpriseAuth() });
    @App({ id: 'one', name: 'one', tools: [remoteTool] })
    class OneApp {}
    await expect(serverWith([OneApp])).rejects.toThrow();
    expect(world.sent).toEqual([]);
  });
});
