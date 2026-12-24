/** The requests work of its own runs in, on Node's AsyncLocalStorage and on the browser async context. */
import 'reflect-metadata';

import { getAsyncContextMode, runRequestExclusive, type RequestEntry } from '@frontmcp/utils';

import { LogLevel, Provider, ProviderScope, Tool, ToolContext, type ScopeEntry } from '../../common';
import { create } from '../../direct/create';
import { type DirectMcpServer } from '../../direct/direct.types';
import { SKILLS_ONLY_REQUEST } from '../../skill/skill-mode.utils';
import { getCallSurface, runOnSurface } from '../call-surface';
import { FrontMcpContext, type FrontMcpContextArgs } from '../frontmcp-context';
import { FrontMcpContextStorage } from '../frontmcp-context-storage';
import { followUpRequest, inRequestOf, ownRequest } from '../request-owner';
import { getRunningTool, runAsTool } from '../running-tool';

const APP_TOKEN = Symbol('app-token');
const BINDINGS = { REGION: 'eu' };
const READER = { clientId: 'reader', token: 'reader-token', user: { sub: 'reader', iss: 'https://idp.example' } };
const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let countersBuilt = 0;

/** Keeps a value for as long as the request it was built for. */
@Provider({ name: 'RequestCounter', scope: ProviderScope.CONTEXT })
class RequestCounter {
  readonly number = ++countersBuilt;
}

@Tool({ name: 'request_counter', inputSchema: {} })
class RequestCounterTool extends ToolContext {
  async execute() {
    return { number: this.get(RequestCounter).number, sub: this.auth.user.sub };
  }
}

export function describeRequestOwner(runtime: string): void {
  describe(`requests of their own (${runtime})`, () => {
    let storage: FrontMcpContextStorage;
    let scope: ScopeEntry;

    beforeEach(() => {
      storage = new FrontMcpContextStorage();
      scope = scopeWith(storage);
    });

    function scopeWith(provided: FrontMcpContextStorage | undefined): ScopeEntry {
      const get = () => {
        if (!provided) throw new Error('not provided');
        return provided;
      };
      return { id: 'desk', providers: { get } } as unknown as ScopeEntry;
    }

    /** A request of the reader, with everything a request can carry. */
    function readerRequest(args: Partial<FrontMcpContextArgs> = {}): FrontMcpContext {
      const request = new FrontMcpContext({
        sessionId: 'reader-session',
        scopeId: 'desk',
        authInfo: { ...READER, transport: { type: 'streamable-http', sendElicitRequest: jest.fn() } } as never,
        metadata: { customHeaders: { 'x-frontmcp-view': 'orders' }, clientIp: '192.0.2.7', userAgent: 'reader/1' },
        config: { requestTimeout: 1234 },
        platformEnv: BINDINGS,
        ...args,
      });
      request.setClientInfo({ name: 'reader-app', version: '1.0.0' }, 'claude');
      request.updateSessionMetadata({ protocol: 'streamable-http' } as never);
      request.setContextToken(APP_TOKEN, 'installed');
      request.setTransport({ type: 'streamable-http', sendElicitRequest: jest.fn(), jsonRpcRequestId: 1 });
      request.setCredentialMiddleware({ applyCredentials: jest.fn() } as never);
      request.setRequestNotificationSink({ log: () => true, progress: () => true });
      request.setMrtrExchange({} as never);
      request.setElicitAnswers([{ question: 'q', result: { status: 'accept', content: {} } }]);
      request.set('kept', 'value');
      return request;
    }

    const inside = <R>(request: FrontMcpContext, fn: () => R): R => storage.runWithContext(request, fn) as R;
    const entered = (entry: RequestEntry): FrontMcpContext => entry.run(() => storage.getStoreOrThrow());

    describe('ownRequest', () => {
      it('names its owner, with the trace and the bindings of the running request and nothing else of it', () => {
        const running = readerRequest();
        const authInfo = { clientId: 'subscriber', user: { sub: 'subscriber', iss: 'https://idp.example' } };

        const own = inside(running, () => entered(ownRequest(scope, { authInfo, sessionId: 'subscriber-session' })));

        expect(own.authInfo).toEqual(authInfo);
        expect(own.sessionId).toBe('subscriber-session');
        expect(own.scopeId).toBe('desk');
        expect(own.traceContext).toEqual(running.traceContext);
        expect(own.platformEnv).toBe(BINDINGS);
        expect(own.requestId).not.toBe(running.requestId);
        expect(own.originId).toBe(own.requestId);
        expect(own.metadata).toEqual({ customHeaders: {} });
        expect(own.clientInfo).toBeUndefined();
        expect(own.platformType).toBeUndefined();
        expect(own.sessionMetadata).toBeUndefined();
        expect(own.transport).toBeUndefined();
        expect(own.getContextTokens().size).toBe(0);
        expect(own.getRequestNotificationSink()).toBeUndefined();
        expect(own.get('kept')).toBeUndefined();
      });

      it('names nobody without an owner', () => {
        const own = inside(readerRequest(), () => entered(ownRequest(scope, {})));

        expect(own.authInfo).toEqual({});
        expect(own.sessionId).toMatch(/^anon:/);
        expect(own.verifiedSessionId).toBeUndefined();
      });

      it('is one request for all its work', async () => {
        const entry = ownRequest(scope, {});

        const requests = [entered(entry), entered(entry), await entry.start(() => storage.getStoreOrThrow())];

        expect(new Set(requests).size).toBe(1);
        expect(entered(ownRequest(scope, {}))).not.toBe(requests[0]);
      });

      it('takes the trace and the bindings of the request it was made in, not of the one that runs it', () => {
        const made = readerRequest();
        const running = readerRequest({ platformEnv: { REGION: 'us' } });
        const entry = inside(made, () => ownRequest(scope, {}));

        const own = inside(running, () => entered(entry));

        expect(own.traceContext.traceId).toBe(made.traceContext.traceId);
        expect(own.platformEnv).toBe(BINDINGS);
      });

      it('starts a trace of its own, and takes other bindings, when told to', () => {
        const running = readerRequest();
        const platformEnv = { REGION: 'us' };

        const own = inside(running, () => entered(ownRequest(scope, { newTrace: true, platformEnv })));

        expect(own.traceContext.traceId).not.toBe(running.traceContext.traceId);
        expect(own.platformEnv).toBe(platformEnv);
      });

      it("has the server's fetch settings", () => {
        storage.configure({ requestTimeout: 77, forwardCallerTokenTo: ['https://api.example'] });

        const own = entered(ownRequest(scope, {}));

        expect(own.config).toMatchObject({ requestTimeout: 77, forwardCallerTokenTo: ['https://api.example'] });
      });

      it('leaves the running tool and surface, which see their request again after it', async () => {
        const running = readerRequest();

        await inside(running, () =>
          runAsTool({ name: 'export', fullName: 'desk.export' }, () =>
            runOnSurface('mcp', async () => {
              const entry = ownRequest(scope, {});
              const seen = await entry.run(async () => {
                await tick();
                return [getRunningTool(), getCallSurface()];
              });
              expect(seen).toEqual([undefined, undefined]);
              expect(getRunningTool()?.name).toBe('export');
              expect(storage.getStore()).toBe(running);
            }),
          ),
        );
      });
    });

    describe('followUpRequest', () => {
      it('is the caller’s request, with a request id of its own', () => {
        const first = readerRequest();

        const later = entered(inside(first, () => followUpRequest(scope)));

        expect(later.requestId).not.toBe(first.requestId);
        expect(later.originId).toBe(first.requestId);
        expect(later.sessionId).toBe('reader-session');
        expect(later.scopeId).toBe('desk');
        expect(later.authInfo).toEqual(READER);
        expect(later.traceContext).toEqual(first.traceContext);
        expect(later.metadata).toEqual(first.metadata);
        expect(later.config).toEqual(first.config);
        expect(later.platformEnv).toBe(BINDINGS);
        expect(later.clientInfo).toEqual({ name: 'reader-app', version: '1.0.0' });
        expect(later.platformType).toBe('claude');
        expect(later.sessionMetadata).toEqual({ protocol: 'streamable-http' });
        expect(later.getContextTokens()).toEqual(new Map([[APP_TOKEN, 'installed']]));
      });

      it('leaves behind what serves the first request alone', () => {
        const later = entered(inside(readerRequest(), () => followUpRequest(scope)));

        expect(later.transport).toBeUndefined();
        expect(later.authInfo).not.toHaveProperty('transport');
        expect(later.credentialMiddleware).toBeUndefined();
        expect(later.getRequestNotificationSink()).toBeUndefined();
        expect(later.getMrtrExchange()).toBeUndefined();
        expect(later.takeElicitAnswer(() => 'q')).toBeUndefined();
        expect(later.get('kept')).toBeUndefined();
      });

      it('is a new request for each piece of work, which the code inside one shares', async () => {
        const entry = inside(readerRequest(), () => followUpRequest(scope));

        const views = [entered(entry), entered(entry), await entry.start(() => storage.getStoreOrThrow())];
        const [outer, nested] = entry.run(() => [storage.getStore(), runOnNoSurface(() => storage.getStore())]);

        expect(new Set(views.map((view) => view.requestId)).size).toBe(3);
        expect(new Set(views.map((view) => view.originId)).size).toBe(1);
        expect(nested).toBe(outer);
      });

      it('is still the first request’s when made inside a later one', () => {
        const first = readerRequest();
        const later = inside(first, () => followUpRequest(scope));

        const latest = later.run(() => followUpRequest(scope));

        expect(entered(latest).originId).toBe(first.requestId);
      });

      it.each([
        ['a request that asked for skills-only mode', true],
        ['any other request', false],
      ])('keeps the mode of %s', (_case, skillsOnly) => {
        const first = readerRequest();
        if (skillsOnly) first.set(SKILLS_ONLY_REQUEST, true);

        expect(entered(inside(first, () => followUpRequest(scope))).has(SKILLS_ONLY_REQUEST)).toBe(skillsOnly);
      });

      it('keeps whether the server admitted the caller', () => {
        const unverifiedRequest = { headers: {} };
        const waiting = inside(readerRequest({ unverifiedRequest }), () => followUpRequest(scope));
        const admitted = inside(readerRequest(), () => followUpRequest(scope));

        expect(entered(waiting).unverifiedRequest).toBe(unverifiedRequest);
        expect(entered(admitted).unverifiedRequest).toBeUndefined();
      });

      it('starts with the caller the server admitted in earlier work', () => {
        const first = readerRequest({ authInfo: { sessionId: 'reader-session' }, unverifiedRequest: { headers: {} } });
        const entry = inside(first, () => followUpRequest(scope));

        entered(entry).admitCaller({ ...READER, expiresAt: Date.now() / 1000 + 60 });

        const later = entered(entry);
        expect(later.unverifiedRequest).toBeUndefined();
        expect(later.authInfo).toMatchObject({ ...READER, sessionId: 'reader-session' });
        expect(first.unverifiedRequest).toBeDefined();
      });

      it.each([
        [
          'the credentials of the caller it admitted have expired',
          (context: FrontMcpContext) => context.admitCaller({ ...READER, expiresAt: Date.now() / 1000 - 1 }),
        ],
        [
          'earlier work served a request of another caller',
          (context: FrontMcpContext) => context.recordAuthorization({ clientId: 'publisher' }),
        ],
      ])('waits for the server to admit the caller when %s', (_case, earlierWork) => {
        const unverifiedRequest = { headers: {} };
        const first = readerRequest({ authInfo: {}, unverifiedRequest });
        const entry = inside(first, () => followUpRequest(scope));

        earlierWork(entered(entry));

        const later = entered(entry);
        expect(later.unverifiedRequest).toBe(unverifiedRequest);
        expect(later.authInfo).toEqual({});
      });

      it('is the request as it was when made', () => {
        const first = readerRequest();
        const entry = inside(first, () => followUpRequest(scope));

        first.updateAuthInfo({ clientId: 'renamed' });
        first.setContextToken('late', 'token');
        entered(entry).updateAuthInfo({ clientId: 'one-view' });

        const later = entered(entry);
        expect(later.authInfo.clientId).toBe('reader');
        expect(later.getContextTokens().has('late')).toBe(false);
      });

      it('names the caller in another caller’s request, which comes back after it', async () => {
        const entry = inside(readerRequest(), () => followUpRequest(scope));
        const publisher = new FrontMcpContext({ sessionId: 'publisher-session', scopeId: 'desk' });

        await inside(publisher, async () => {
          const seen = await entry.run(async () => {
            await tick();
            return storage.getStore()?.sessionId;
          });
          expect(seen).toBe('reader-session');
          expect(storage.getStore()).toBe(publisher);
        });
      });
    });

    describe('inRequestOf', () => {
      const PUBLISHER = { clientId: 'publisher', user: { sub: 'publisher', iss: 'https://idp.example' } };
      const DESK_TOOL = { name: 'desk', fullName: 'app.desk' };

      /** The request a call of an object runs in, for one that keeps `own` or names `authInfo`. */
      const requestOf = (own: FrontMcpContext | undefined, authInfo: object = {}, from = scope) =>
        inRequestOf(
          { scope: from, authInfo, tryGetContext: () => own, _toolInternal: DESK_TOOL, _turnInternal: undefined },
          async () => ({ request: storage.getStore(), tool: getRunningTool(), surface: getCallSurface() }),
        );

      it.each([
        ['a request of another caller', () => readerRequest({ authInfo: PUBLISHER as never })],
        ['a request that names nobody', () => readerRequest({ authInfo: undefined })],
        ['no request', () => undefined],
      ])('enters the own request of an object in %s, as the tool the object is', async (_which, other) => {
        const own = readerRequest();
        const running = other();
        const call = () => requestOf(own);

        const seen = await (running
          ? inside(running, () => runAsTool({ name: 'other', fullName: 'app.other' }, () => runOnSurface('job', call)))
          : call());

        expect(seen.request).toBe(own);
        expect([seen.tool, seen.surface]).toEqual([DESK_TOOL, undefined]);
      });

      it('enters the own request in another one of the same caller, or stays there where requests take turns', async () => {
        const own = readerRequest();
        const running = readerRequest();

        const { request } = await runRequestExclusive(() => inside(running, () => requestOf(own)));

        expect(request).toBe(getAsyncContextMode() === 'native' ? own : running);
      });

      const ofTenant = (tenant: string) => ({ ...READER, extra: { tenant } }) as never;

      it.each([
        ['another subject', READER as never, PUBLISHER as never],
        ['the same subject in another tenant', ofTenant('north'), ofTenant('south')],
        [
          'the same subject of another issuer',
          READER,
          { ...READER, user: { sub: 'reader', iss: 'https://b.example' } },
        ],
        ['nobody who is signed in', READER, { sessionId: 'page-session' } as never],
      ])('waits where requests take turns for the end of a running request of %s', async (_whose, authInfo, others) => {
        const own = readerRequest({ authInfo });
        const running = readerRequest({ authInfo: others });
        let call: ReturnType<typeof requestOf> | undefined;

        const meanwhile = await runRequestExclusive(() =>
          inside(running, async () => {
            call = requestOf(own);
            return Promise.race([call.then(() => 'answered'), tick(10).then(() => 'waiting')]);
          }),
        );

        expect(meanwhile).toBe(getAsyncContextMode() === 'native' ? 'answered' : 'waiting');
        expect((await call)?.request).toBe(own);
      });

      it.each([
        ['nobody was admitted for yet', { unverifiedRequest: { headers: { authorization: 'Bearer a' } } }],
        ['the server made for nobody', {}],
      ])(
        'enters the own request that %s, also when the running one that awaits it names nobody',
        async (_whose, args) => {
          const own = readerRequest({ authInfo: {}, ...args });
          const running = readerRequest({ authInfo: {} });

          const { request } = await runRequestExclusive(() => inside(running, () => requestOf(own)));

          expect(request).toBe(own);
        },
      );

      it('stays in later work of the own request', async () => {
        const own = readerRequest();
        const later = inside(own, () => followUpRequest(scope));

        const [running, seen] = await later.run(async () => [storage.getStore(), await requestOf(own)] as const);

        expect(running?.requestId).not.toBe(own.requestId);
        expect(seen.request).toBe(running);
      });

      it.each([
        ['names nobody', {}],
        ['names the same caller', { clientId: 'reader' }],
      ])('stays in the running request for an object that keeps none and %s', async (_case, authInfo) => {
        const running = readerRequest();

        const { request } = await inside(running, () => requestOf(undefined, authInfo));

        expect(request).toBe(running);
      });

      const publisherOf = (tenant: string, iss = PUBLISHER.user.iss) =>
        readerRequest({ authInfo: { ...PUBLISHER, user: { sub: 'publisher', iss }, extra: { tenant } } as never });

      it.each([
        ['another caller', () => readerRequest()],
        ['the same subject in another tenant', () => publisherOf('south')],
        ['the same subject of another issuer', () => publisherOf('north', 'https://other.example')],
        ['nobody', () => readerRequest({ authInfo: undefined })],
        ['no request', () => undefined],
      ])('makes a request for an object that keeps none and names a caller: running, %s', async (_which, other) => {
        const authInfo = { ...PUBLISHER, sessionId: 'publisher-session', extra: { tenant: 'north' } };
        const running = other();
        const call = () => requestOf(undefined, authInfo);

        const { request, tool } = await (running ? inside(running, call) : call());

        expect(tool).toEqual(DESK_TOOL);
        expect(request?.authInfo).toEqual(authInfo);
        expect(request?.metadata).toEqual({ customHeaders: {} });
        // The id alone does not say that the server verified the session
        expect(request?.verifiedSessionId).toBeUndefined();
      });

      // A createInMemoryServer() client whose auth info names nobody: it holds its session, and a token if it got one
      const PAGE = { sessionId: 'page-session', token: 'page-token' };
      const anonymous = (iss: string, sessionId = 'page-session', token = '') => {
        const sub = `anon:${sessionId}`;
        return { clientId: sub, user: { iss, sub }, sessionId, token };
      };
      // What `server.callTool()` names for a user it is not told
      const untold = (sessionId = 'page-session', token = 'page-token', iss = 'direct') => {
        return { clientId: 'direct', user: { iss, sub: 'direct' }, sessionId, token };
      };
      const ofIssuer = (sessionId?: string, token?: string) => untold(sessionId, token, 'https://idp.example');

      it.each([
        ['a request of a caller', () => readerRequest()],
        ['a request in another session', () => readerRequest({ authInfo: { ...PAGE, sessionId: 'other-session' } })],
        ['a request with another token', () => readerRequest({ authInfo: { ...PAGE, token: 'other-token' } })],
        [
          'a request nobody was admitted for yet',
          () => readerRequest({ authInfo: { ...PAGE }, unverifiedRequest: { headers: {} } }),
        ],
        ['no request', () => undefined],
      ])(
        "makes a request in the client's session for an object of one without a name, in %s",
        async (_which, other) => {
          const running = other();
          const call = () => requestOf(undefined, PAGE);

          const { request, tool } = await (running ? inside(running, call) : call());

          expect(tool).toEqual(DESK_TOOL);
          expect(request?.authInfo).toEqual(PAGE);
          expect([request?.sessionId, request?.verifiedSessionId]).toEqual(['page-session', 'page-session']);
        },
      );

      it.each<[string, object]>([
        ['a client without a name', PAGE],
        ['an anonymous caller', anonymous('direct')],
        ['a user the entry point is not told', untold()],
        ['a user of whom only the issuer is told', ofIssuer()],
      ])('stays in a running request of the same session and token for an object of %s', async (_whose, authInfo) => {
        const running = readerRequest({ authInfo: { ...authInfo } });

        expect((await inside(running, () => requestOf(undefined, authInfo))).request).toBe(running);
      });

      it.each<[string, object, object]>([
        ['an anonymous caller in a request of one with another id', anonymous('direct'), anonymous('direct', 'other')],
        [
          'an anonymous caller in a request of one with another token',
          anonymous('direct'),
          anonymous('direct', 'page-session', 'other-token'),
        ],
        ['a user the entry point is not told in a request in another session', untold(), untold('other-session')],
        [
          'a user the entry point is not told in a request with another token',
          untold(),
          untold('page-session', 'other-token'),
        ],
        [
          'a user of whom only the issuer is told in a request in another session',
          ofIssuer(),
          ofIssuer('other-session'),
        ],
        [
          'a user of whom only the issuer is told in a request with another token',
          ofIssuer(),
          ofIssuer('page-session', 'other-token'),
        ],
      ])('makes a request for an object of %s', async (_which, authInfo, others) => {
        const { request } = await inside(readerRequest({ authInfo: others }), () => requestOf(undefined, authInfo));

        expect(request?.authInfo).toEqual(authInfo);
      });

      const signedIn = (iss: string, tenant?: string) => ({
        clientId: 'ada',
        user: { iss, sub: 'ada' },
        ...(tenant && { extra: { tenant } }),
      });
      /** The caller as an app names them on a server whose apps sign users in in more than one way. */
      const atSignIn = (authInfo: object) => ({ ...authInfo, extra: { signInIssuer: 'https://shop.example/desk' } });
      const signedOut: Record<string, object> = {
        'a connect() client': anonymous('direct', 'client-session'),
        'server.callTool()': anonymous('direct', 'server-session'),
        'server.callTool() for a user without a sub': { clientId: 'direct', user: { iss: 'direct', sub: 'direct' } },
        'the WebMCP plugin': anonymous('webmcp', 'webmcp-session'),
        'a client without a name': PAGE,
      };
      const pairs = Object.keys(signedOut).flatMap((own) => Object.keys(signedOut).map((other) => [own, other]));

      it.each<[string, object, object]>([
        ...pairs.map(([own, other]): [string, object, object] => [
          `${own} and ${other}, with nobody signed in`,
          signedOut[own],
          signedOut[other],
        ]),
        ['one user, whose issuer neither entry point knows', signedIn('direct'), signedIn('webmcp')],
        ['one user, whose issuer the WebMCP plugin does not know', signedIn('https://idp.example'), signedIn('webmcp')],
        [
          'one user, whose issuer and tenant one of them knows',
          signedIn('https://idp.example', 'north'),
          signedIn('direct'),
        ],
        [
          'one user of an app with its own sign-in, whose issuer one of them knows',
          signedIn('https://idp.example'),
          atSignIn(signedIn('direct')),
        ],
        [
          'nobody signed in at an app with its own sign-in, for a user without a sub and a client',
          atSignIn(signedOut['server.callTool() for a user without a sub'] as { user: object }),
          signedOut['a connect() client'],
        ],
      ])('is answered while a request awaits it: %s', async (_which, authInfo, others) => {
        const own = readerRequest({ authInfo: authInfo as never });
        const running = readerRequest({ authInfo: others as never });

        const { request } = await runRequestExclusive(() => inside(running, () => requestOf(own)));

        expect(request?.authInfo).toEqual(expect.objectContaining(authInfo));
      });

      it('makes no request where none runs for an object that names nobody, or where the server keeps none', async () => {
        expect((await requestOf(undefined)).request).toBeUndefined();
        expect((await requestOf(readerRequest(), PUBLISHER, scopeWith(undefined))).request).toBeUndefined();
      });
    });

    it.each([
      ['a scope without a context storage', () => ownRequest(scopeWith(undefined), {})],
      ['a scope without a context storage, later', () => followUpRequest(scopeWith(undefined))],
    ])('runs work outside every request for %s', async (_case, entry) => {
      await inside(readerRequest(), async () => {
        const made = entry();
        expect(made.run(() => storage.getStore())).toBeUndefined();
      });
      await expect(entry().start(() => storage.getStore())).resolves.toBeUndefined();
    });

    it('runs later work outside every request when made outside one', () => {
      const entry = followUpRequest(scope);

      inside(readerRequest(), () => expect(entry.run(() => storage.getStore())).toBeUndefined());
    });

    it('runs later work of shared work as shared work, with its bindings and no caller', () => {
      const shared = readerRequest().forSharedWork() as FrontMcpContext;
      const entry = inside(shared, () => followUpRequest(scope));

      const contexts = inside(readerRequest(), () => [entered(entry), entered(entry)]);

      expect(contexts.map(({ bindingsOnly, platformEnv }) => [bindingsOnly, platformEnv])).toEqual([
        [true, BINDINGS],
        [true, BINDINGS],
      ]);
    });

    it('takes a turn of its own for work started from a request that does not await it', async () => {
      const order: string[] = [];
      let started: Promise<unknown> | undefined;
      const publisher = new FrontMcpContext({ sessionId: 'publisher-session', scopeId: 'desk' });
      const reader = inside(readerRequest(), () => followUpRequest(scope));

      await runRequestExclusive(() =>
        inside(publisher, async () => {
          started = reader.start(async () => {
            order.push(`work of ${storage.getStore()?.sessionId}`);
            await tick();
            order.push(`still ${storage.getStore()?.sessionId}`);
          });
          await tick(5);
          order.push(`request of ${storage.getStore()?.sessionId}`);
        }),
      );
      await started;

      const work = ['work of reader-session', 'still reader-session'];
      const request = ['request of publisher-session'];
      expect(order).toEqual(getAsyncContextMode() === 'native' ? [...work, ...request] : [...request, ...work]);
    });

    describe('on a server', () => {
      let server: DirectMcpServer;

      beforeAll(async () => {
        server = await create({
          info: { name: 'request-owner', version: '1.0.0' },
          providers: [RequestCounter],
          tools: [RequestCounterTool],
          logging: { level: LogLevel.Off },
          cacheKey: `request-owner:${runtime}`,
        });
      });

      afterAll(async () => {
        await server.dispose();
      });

      /** Later work for a reader whose request on the server was made with `args`, and a tool call that counts in it. */
      function laterWork(args: Partial<FrontMcpContextArgs> = {}) {
        const served = (server as unknown as { scope: ScopeEntry }).scope;
        const contexts = served.providers.get(FrontMcpContextStorage);
        const request = { method: 'tools/call', params: { name: 'request_counter', arguments: {} } };
        const count = async () => {
          const ctx = { authInfo: args.authInfo };
          const result = await served.runFlow('tools:call-tool', { request, ctx } as never);
          return result?.structuredContent;
        };
        const first = readerRequest({ scopeId: served.id, ...args });
        const entry = contexts.runWithContext(first, () => followUpRequest(served)) as RequestEntry;
        return { entry, count, countInFirst: async () => contexts.runWithContext(first, count) };
      }

      it('builds the providers of a request anew for each later piece of work', async () => {
        const { entry, count } = laterWork();

        const views = await entry.run(async () => [await count(), await count()]);
        const next = await entry.run(count);

        expect(views.map((view) => view?.sub)).toEqual(['reader', 'reader']);
        expect(next?.sub).toBe('reader');
        expect(views[1]?.number).toBe(views[0]?.number);
        expect(next?.number).not.toBe(views[0]?.number);
      });

      it('has the providers of the session in all later work when the server verified one', async () => {
        const { entry, count, countInFirst } = laterWork({ authInfo: { ...READER, sessionId: 'reader-session' } });

        const counts = [await countInFirst(), await entry.run(count), await entry.run(count)];

        expect(counts.map((seen) => seen?.sub)).toEqual(['reader', 'reader', 'reader']);
        expect(new Set(counts.map((seen) => seen?.number)).size).toBe(1);
      });
    });
  });
}

function runOnNoSurface<R>(fn: () => R): R {
  let result!: R;
  void runOnSurface(undefined, async () => {
    result = fn();
  });
  return result;
}
