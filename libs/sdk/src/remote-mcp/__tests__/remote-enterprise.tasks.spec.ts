/**
 * Long calls at a remote people sign in at as themselves: its tasks and questions are those of the person who calls, and
 * end with their sign-in here.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import {
  enterpriseAuth,
  EnterpriseWorld,
  REMOTE,
  type Person,
} from '../../__test-utils__/helpers/enterprise-remote.helpers';
import type { RemoteClientOptions } from '../../common';
import type { RemoteInputCall } from '../../common/metadata/remote-client.metadata';
import { RemoteAuthError } from '../../errors/remote.errors';
import { McpClientService } from '../mcp-client.service';
import { providerSignInProofs } from '../provider-sign-in-proofs';

const ada: Person = { sub: 'ada' };
const grace: Person = { sub: 'grace' };
const AT = '2026-12-31T00:00:00Z';
const TASK = {
  taskId: 'export-1',
  status: 'working',
  createdAt: AT,
  lastUpdatedAt: AT,
  ttlMs: null,
  pollIntervalMs: 100,
};
const started = { ...TASK, resultType: 'task' };
const doneFor = (person: string) => ({
  ...TASK,
  status: 'completed',
  result: { content: [{ type: 'text', text: person }] },
});

describe('a long call at an enterprise remote', () => {
  let world: EnterpriseWorld;
  let service: McpClientService;

  beforeEach(() => {
    world = new EnterpriseWorld();
    world.stateless = true;
    jest.spyOn(globalThis, 'fetch').mockImplementation(world.fetch);
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
    expect(world.mixUps).toEqual([]);
  });

  async function connect(client: RemoteClientOptions = {}, auth: Parameters<typeof enterpriseAuth>[0] = {}) {
    service = new McpClientService(createMockLogger(), { enableAutoReconnect: false, enableHealthCheck: false });
    await service.connect({
      appId: 'mail',
      name: 'mail',
      transportType: 'http',
      url: REMOTE,
      transportOptions: { fallbackToSSE: false, protocolVersion: '2026-07-28', timeout: 300, retryDelayMs: 1 },
      auth: enterpriseAuth(auth),
      signInProofs: providerSignInProofs({ auth: world.auth }),
      client,
    });
  }

  const call = (authInfo: Awaited<ReturnType<EnterpriseWorld['signIn']>>) =>
    service.callTool('mail', 'whoami', {}, { authInfo });
  const requestsAbout = (method: string) => world.sent.filter((request) => request.startsWith(`remote ${method}`));

  it('waits for its task longer than one request may take, with the token of the person', async () => {
    let polls = 0;
    world.answerCall = (method, _params, person) =>
      method === 'tools/call' ? started : ++polls < 6 ? TASK : doneFor(person);
    await connect();

    expect(await call(await world.signIn(ada))).toMatchObject({ content: [{ text: 'ada' }] });
    expect(requestsAbout('tasks/get')).toEqual(Array(6).fill('remote tasks/get ada'));
    expect(world.clientCapabilities.at(-1)).toEqual({
      extensions: {
        'io.modelcontextprotocol/tasks': {},
        'io.modelcontextprotocol/enterprise-managed-authorization': {},
      },
    });
  });

  it('leaves its token to the client session that made it, not to the one before', async () => {
    await connect({}, { maxSessions: 1 });
    const before = await world.signIn(ada);
    const caller = { ...before, sessionId: 'the-next-client-session' };
    await call(before);
    const endsAt = Date.now() + 1_500;
    world.answerCall = (method, _params, person) =>
      method === 'tools/call' ? started : Date.now() < endsAt ? TASK : doneFor(person);
    await call(caller);
    world.answerCall = undefined;
    // Closes the session at the remote, so that only the token is left
    await call(await world.signIn(grace));

    service.endClientSession(caller.sessionId);
    await call(before);
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('leaves no token when its client session ends after the one of a later call', async () => {
    let isDone = false;
    world.answerCall = (method, _params, person) => {
      if (method === 'tools/call') return requestsAbout('tools/call').length === 1 ? started : undefined;
      return isDone ? doneFor(person) : TASK;
    };
    await connect({ maxWaitMs: 60_000 });
    const [caller, later] = ['long', 'later'].map((sessionId) => ({ sessionId }));
    const person = await world.signIn(ada);
    const longCall = call({ ...person, ...caller });
    while (requestsAbout('tasks/get').length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await call({ ...person, ...later });
    service.endClientSession(later.sessionId);
    const pollsBefore = requestsAbout('tasks/get').length;
    while (requestsAbout('tasks/get').length < pollsBefore + 2) await new Promise((resolve) => setTimeout(resolve, 20));
    isDone = true;
    expect(await longCall).toMatchObject({ content: [{ text: 'ada' }] });

    service.endClientSession(caller.sessionId);
    const issuedBefore = world.issuedTo(ada);
    await call({ ...person, ...later });
    expect(world.issuedTo(ada)).toBe(issuedBefore + 1);
  });

  it('ends when its client session ends, and asks the remote to stop the task', async () => {
    world.answerCall = (method) => (method === 'tools/call' ? started : method === 'tasks/get' ? TASK : {});
    await connect({ maxWaitMs: 60_000 });
    const caller = await world.signIn(ada);
    const longCall = call(caller).catch((error: unknown) => error);
    while (requestsAbout('tasks/get').length < 1) await new Promise((resolve) => setTimeout(resolve, 20));

    service.endClientSession(caller.sessionId);
    expect(await longCall).toMatchObject({ signIn: 'ended' });
    expect(requestsAbout('tasks/cancel')).toEqual(['remote tasks/cancel ada']);
    expect(world.issuedTo(ada)).toBe(1);
  });

  it('ends when the person signs out during it, and asks the remote to stop the task', async () => {
    world.answerCall = (method) => (method === 'tools/call' ? started : method === 'tasks/get' ? TASK : {});
    await connect({ maxWaitMs: 60_000 });
    const caller = await world.signIn(ada);
    const longCall = call(caller).catch((error: unknown) => error);
    while (requestsAbout('tasks/get').length < 2) await new Promise((resolve) => setTimeout(resolve, 20));

    await world.signOut(caller);
    const signedOutAt = Date.now();
    const failure = await longCall;

    expect(failure).toBeInstanceOf(RemoteAuthError);
    expect(failure).toMatchObject({ signIn: 'ended' });
    expect(Date.now() - signedOutAt).toBeLessThan(3_000);
    expect(requestsAbout('tasks/cancel')).toEqual(['remote tasks/cancel ada']);
    expect(requestsAbout('tools/call')).toHaveLength(1);
  });

  it.each([
    ['the identity provider with invalid_grant', { idpRefuses: 'invalid_grant' }],
    ['the identity provider with login_required', { idpRefuses: 'login_required' }],
    ['the identity provider with consent_required', { idpRefuses: 'consent_required' }],
    ['the authorization server of the remote', { asRefuses: 'invalid_grant' }],
  ])('ends when a new token is needed and refused by %s, and asks to stop the task', async (_case, refusal) => {
    world.answerCall = (method) => (method === 'tools/call' ? started : method === 'tasks/get' ? TASK : {});
    world.tokenSeconds = 2;
    await connect({ maxWaitMs: 60_000 });
    const longCall = call(await world.signIn(ada)).catch((error: unknown) => error);
    while (requestsAbout('tasks/get').length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
    Object.assign(world, refusal);
    const refusedFrom = Date.now();

    const failure = await longCall;

    expect(failure).toBeInstanceOf(RemoteAuthError);
    expect(failure).toMatchObject({ signIn: 'refused', error: Object.values(refusal)[0] });
    expect(Date.now() - refusedFrom).toBeLessThan(3_000);
    expect(requestsAbout('tasks/cancel')).toHaveLength(1);
    expect(requestsAbout('tools/call')).toHaveLength(1);
  });

  it('goes on after an identity provider that gave no answer for a while', async () => {
    let isDone = false;
    world.answerCall = (method, _params, person) =>
      method === 'tools/call' ? started : isDone ? doneFor(person) : TASK;
    world.tokenSeconds = 2;
    await connect({ maxWaitMs: 60_000 });
    const longCall = call(await world.signIn(ada));
    while (requestsAbout('tasks/get').length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
    world.idpIsDown = true;
    while (world.sent.filter((request) => request === 'idp').length < 2)
      await new Promise((resolve) => setTimeout(resolve, 20));
    world.idpIsDown = false;
    isDone = true;

    expect(await longCall).toMatchObject({ content: [{ text: 'ada' }] });
    expect(requestsAbout('tasks/cancel')).toEqual([]);
  }, 15_000);

  it('asks its questions of the person who calls, also when calls of two people overlap', async () => {
    const question = { method: 'elicitation/create', params: { mode: 'form', message: 'All?', requestedSchema: {} } };
    world.answerCall = (_method, params, person) =>
      params['inputResponses']
        ? { content: [{ type: 'text', text: `${person}: ${JSON.stringify(params['inputResponses'])}` }] }
        : { resultType: 'input_required', inputRequests: { q: question }, requestState: 's' };
    const onElicit = jest.fn(async (_params: Record<string, unknown>, { authInfo }: RemoteInputCall) => ({
      action: 'accept',
      content: { by: authInfo?.clientId },
    }));
    await connect({ input: { onElicit } });

    const answers = await Promise.all([call(await world.signIn(ada)), call(await world.signIn(grace))]);

    expect(answers.map(({ content }) => JSON.stringify(content))).toEqual([
      expect.stringMatching(/ada: .*by.*ada/),
      expect.stringMatching(/grace: .*by.*grace/),
    ]);
    expect(onElicit).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['is made again when the list of the person says that a second run does no harm', { idempotentHint: true }, 2],
    ['is not made again when that list does not say so', {}, 1],
  ])('that the remote drops %s', async (_case, annotations, calls) => {
    world.toolAnnotations = annotations;
    await connect();
    const caller = await world.signIn(ada);
    await service.capabilitiesFor('mail', caller, 60_000);
    let dropped = 0;
    world.answerCall = () => {
      if (++dropped === 1)
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
      return undefined;
    };

    await call(caller).catch(() => undefined);

    expect(requestsAbout('tools/call')).toHaveLength(calls);
  });
});
