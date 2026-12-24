/**
 * `DELETE /mcp` (`handleDeleteSession`): ends the session for every caller the flow
 * authorized, public and anonymous ones included (#713), and a relayed DELETE names the node
 * that owns the session in `X-FrontMCP-Machine-Id` (#714).
 */
import 'reflect-metadata';

import { getMachineId, resetRuntimeContext } from '@frontmcp/utils';

import { FlowControl, httpOutputSchema, ServerRequestTokens } from '../../../common';
import { InvalidTransportSessionError, SessionEndUnconfirmedError } from '../../../errors';
import { NotificationService } from '../../../notification/notification.service';
import HttpRequestFlow from '../http.request.flow';

/** A session the server does not hold: a JSON-RPC -32600 envelope at HTTP 404, as an unknown id is answered (#1704). */
const SESSION_NOT_FOUND = {
  status: 404,
  body: {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } },
  },
};

type TransportServiceStub = {
  destroyTransporter: jest.Mock;
  endSessionOnOtherInstances: jest.Mock;
  deleteStoredSession: jest.Mock;
};

function createStage(
  authorization: { token: string } | undefined,
  transportService: TransportServiceStub,
  sessionId = 'sess-1',
) {
  const stage = Object.create(HttpRequestFlow.prototype) as HttpRequestFlow & Record<string, unknown>;
  const request = {
    method: 'DELETE',
    headers: { 'mcp-session-id': sessionId },
    [ServerRequestTokens.sessionId]: sessionId,
    [ServerRequestTokens.auth]: authorization,
  };
  const response = { setHeader: jest.fn() };
  Object.assign(stage, {
    scope: {
      transportService,
      notifications: {
        terminateSession: jest.fn(),
        terminationEpoch: jest.fn(),
        markSessionEnded: jest.fn(),
        sessionEndSettled: jest.fn().mockResolvedValue(undefined),
      },
    },
    metadata: { outputSchema: httpOutputSchema },
    logger: { verbose: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
    requestId: 'req-1',
    requestStartTime: Date.now(),
    state: new Map<string, unknown>(),
    rawInput: { request, response },
  });
  return { stage, response };
}

async function runStage(stage: HttpRequestFlow, stageName: string): Promise<FlowControl | undefined> {
  try {
    await (stage as unknown as Record<string, () => Promise<void>>)[stageName]();
    return undefined;
  } catch (error) {
    if (error instanceof FlowControl) return error;
    throw error;
  }
}

function transportServiceStub(): TransportServiceStub {
  return {
    destroyTransporter: jest.fn().mockResolvedValue(undefined),
    endSessionOnOtherInstances: jest.fn().mockResolvedValue(undefined),
    deleteStoredSession: jest.fn().mockResolvedValue(undefined),
  };
}

describe('http:request handleDeleteSession', () => {
  it('destroys the transport and the stored session of a public session (empty token)', async () => {
    const transportService = transportServiceStub();
    const { stage } = createStage({ token: '' }, transportService);

    const control = await runStage(stage, 'handleDeleteSession');

    expect(control?.output).toMatchObject({ status: 204 });
    expect(transportService.destroyTransporter).toHaveBeenCalledWith('streamable-http', '', 'sess-1');
    expect(transportService.destroyTransporter).toHaveBeenCalledWith('sse', '', 'sess-1');
    expect(transportService.deleteStoredSession).toHaveBeenCalledWith('sess-1');
  });

  it('answers 204 only once what providers keep for the session has been released', async () => {
    const transportService = transportServiceStub();
    const { stage } = createStage({ token: '' }, transportService);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const notifications = (stage as unknown as { scope: { notifications: Record<string, jest.Mock> } }).scope
      .notifications;
    notifications['sessionEndSettled'].mockReturnValue(released);

    let answered = false;
    const running = runStage(stage, 'handleDeleteSession').then((control) => {
      answered = true;
      return control;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);

    release();
    const control = await running;
    expect(notifications['sessionEndSettled']).toHaveBeenCalledWith('sess-1');
    expect(control?.output).toMatchObject({ status: 204 });
  });

  it('deletes the stored session even when no transport is live here (after a restart)', async () => {
    const transportService = transportServiceStub();
    transportService.destroyTransporter.mockRejectedValue(new Error('Invalid session'));
    const { stage } = createStage({ token: 'tok' }, transportService);

    await runStage(stage, 'handleDeleteSession');

    expect(transportService.deleteStoredSession).toHaveBeenCalledWith('sess-1');
  });

  it('does not answer 204 when the stored session could not be deleted', async () => {
    const transportService = transportServiceStub();
    transportService.deleteStoredSession.mockRejectedValue(new Error('Redis down'));
    const { stage } = createStage({ token: '' }, transportService);

    await expect(runStage(stage, 'handleDeleteSession')).rejects.toThrow('Redis down');
  });

  it('logs only the start of the session id it ends, so the log does not hold a usable id', async () => {
    const sessionId = 'Q2hhbmdlTWVJdk9ubHk.dGFnLXRhZy10YWctdGFn.Y2lwaGVydGV4dC10aGF0LWlzLWxvbmc';
    const { stage } = createStage({ token: '' }, transportServiceStub(), sessionId);

    await runStage(stage, 'handleDeleteSession');

    const logged = JSON.stringify((stage['logger'] as unknown as { info: jest.Mock }).info.mock.calls);
    expect(logged).toContain(`${sessionId.slice(0, 20)}...`);
    expect(logged).not.toContain(sessionId);
  });

  it('answers 204 only once its transports closed and the other instances confirmed (#1446)', async () => {
    const transportService = transportServiceStub();
    let closed: () => void = () => undefined;
    let confirmed: () => void = () => undefined;
    transportService.destroyTransporter.mockReturnValue(new Promise<void>((resolve) => (closed = resolve)));
    transportService.endSessionOnOtherInstances.mockReturnValue(new Promise<void>((resolve) => (confirmed = resolve)));
    const { stage } = createStage({ token: '' }, transportService);
    let answered = false;
    const deleting = runStage(stage, 'handleDeleteSession').finally(() => (answered = true));
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    await settle();
    expect(answered).toBe(false);
    expect(transportService.endSessionOnOtherInstances).not.toHaveBeenCalled();
    closed();
    await settle();
    expect(transportService.endSessionOnOtherInstances).toHaveBeenCalledWith('sess-1');
    expect(answered).toBe(false);
    confirmed();

    expect((await deleting)?.output).toMatchObject({ status: 204 });
  });

  it.each([
    ['the owner over the bus', 'destroyTransporter'],
    ['another instance sharing the session store', 'endSessionOnOtherInstances'],
    ['a session store that is not reached yet', 'deleteStoredSession'],
  ] as const)(
    'answers a retryable 503, not 204, when %s does not confirm it closed the session (#1446)',
    async (_holder, method) => {
      const transportService = transportServiceStub();
      transportService[method].mockRejectedValue(new SessionEndUnconfirmedError('node-2', 7, 'no answer', 'timed-out'));
      const { stage } = createStage({ token: '' }, transportService);

      const control = await runStage(stage, 'handleDeleteSession');

      expect(control?.output).toMatchObject({
        status: 503,
        headers: expect.objectContaining({ 'Retry-After': '7' }),
        body: {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32603,
            message: expect.stringContaining('Retry the DELETE'),
            data: { code: 'SESSION_END_UNCONFIRMED', retryAfterMs: 7000, errorId: expect.any(String) },
          },
        },
      });
      // The session is ended everywhere else: a retried DELETE asks the holder again
      expect(transportService.deleteStoredSession).toHaveBeenCalledWith('sess-1');
    },
  );

  it('fails the DELETE when asking the other instances fails otherwise', async () => {
    const transportService = transportServiceStub();
    transportService.endSessionOnOtherInstances.mockRejectedValue(new Error('Redis down'));
    const { stage } = createStage({ token: '' }, transportService);

    await expect(runStage(stage, 'handleDeleteSession')).rejects.toThrow('Redis down');
  });

  it('touches no transport when the request carries no verified authorization', async () => {
    const transportService = transportServiceStub();
    const { stage } = createStage(undefined, transportService);

    await runStage(stage, 'handleDeleteSession');

    expect(transportService.destroyTransporter).not.toHaveBeenCalled();
    expect(transportService.deleteStoredSession).not.toHaveBeenCalled();
  });
});

describe('http:request, a DELETE sent again while the holder has not confirmed (#1446)', () => {
  /** A DELETE run through the router and handleDeleteSession stages, as the flow runs them. */
  async function deleteThroughStages(
    transportService: TransportServiceStub,
    terminated: Set<string>,
    ended = new Set<string>(),
  ) {
    const stage = Object.create(HttpRequestFlow.prototype) as HttpRequestFlow & Record<string, unknown>;
    const authorization = { token: '', session: { id: 'sess-1', payload: { protocol: 'streamable-http' } } };
    const state = new Map<string, unknown>();
    const request = { method: 'DELETE', path: '/', headers: { 'mcp-session-id': 'sess-1' }, query: {} };
    Object.assign(stage, {
      scope: {
        metadata: { transport: { protocol: 'modern' } },
        transportService,
        notifications: {
          terminateSession: (sessionId: string) => terminated.add(sessionId),
          terminationEpoch: () => undefined,
          isSessionTerminated: (sessionId: string) => terminated.has(sessionId),
          unmarkTerminated: (sessionId: string) => {
            terminated.delete(sessionId);
            ended.delete(sessionId);
          },
          markSessionEnded: (sessionId: string) => terminated.has(sessionId) && ended.add(sessionId),
          isSessionEnded: (sessionId: string) => ended.has(sessionId),
          sessionEndSettled: () => Promise.resolve(),
        },
      },
      metadata: { outputSchema: httpOutputSchema },
      logger: { verbose: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
      requestId: 'req-1',
      requestStartTime: Date.now(),
      state: {
        required: { verifyResult: { kind: 'authorized', authorization } },
        set: (key: string, value: unknown) => state.set(key, value),
        get: (key: string) => state.get(key),
      },
      rawInput: { request, response: { setHeader: jest.fn() } },
    });
    const routed = await runStage(stage, 'router');
    if (routed) return routed.output;
    expect(state.get('intent')).toBe('delete-session');
    return (await runStage(stage, 'handleDeleteSession'))?.output;
  }

  it('asks the holder again each time, never answering 404 for the session it ended itself', async () => {
    const transportService = transportServiceStub();
    transportService.endSessionOnOtherInstances.mockRejectedValue(
      new SessionEndUnconfirmedError('1 of 1 other instances', 5, 'no answer', 'timed-out'),
    );
    const terminated = new Set<string>();

    const first = await deleteThroughStages(transportService, terminated);
    const second = await deleteThroughStages(transportService, terminated);

    expect([first, second]).toEqual([
      expect.objectContaining({ status: 503 }),
      expect.objectContaining({ status: 503 }),
    ]);
    expect(terminated.has('sess-1')).toBe(true);
    expect(transportService.endSessionOnOtherInstances).toHaveBeenCalledTimes(2);
    expect(transportService.destroyTransporter).toHaveBeenCalledTimes(4);
  });

  it('answers 204 once the holder confirms a DELETE sent again, then 404 to the next one', async () => {
    const transportService = transportServiceStub();
    transportService.endSessionOnOtherInstances.mockRejectedValueOnce(
      new SessionEndUnconfirmedError('1 of 1 other instances', 5, 'no answer', 'timed-out'),
    );
    const terminated = new Set<string>();
    const ended = new Set<string>();

    const statuses: unknown[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await deleteThroughStages(transportService, terminated, ended))?.status);

    expect(statuses).toEqual([503, 204, 404]);
    expect(transportService.endSessionOnOtherInstances).toHaveBeenCalledTimes(2);
  });
});

describe('http:request, a DELETE of a session already ended', () => {
  async function deleteThroughStages(
    notifications: Record<string, (sessionId: string) => unknown>,
    prepare: (transportService: TransportServiceStub) => void = () => undefined,
    skillSession?: { endSession: (sessionId: string) => Promise<void> },
  ) {
    const stage = Object.create(HttpRequestFlow.prototype) as HttpRequestFlow & Record<string, unknown>;
    const authorization = { token: '', session: { id: 'sess-1', payload: { protocol: 'streamable-http' } } };
    const state = new Map<string, unknown>();
    const request = { method: 'DELETE', path: '/', headers: { 'mcp-session-id': 'sess-1' }, query: {} };
    const transportService = transportServiceStub();
    prepare(transportService);
    Object.assign(stage, {
      scope: { metadata: { transport: { protocol: 'modern' } }, transportService, notifications, skillSession },
      metadata: { outputSchema: httpOutputSchema },
      logger: { verbose: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
      requestId: 'req-1',
      requestStartTime: Date.now(),
      state: {
        required: { verifyResult: { kind: 'authorized', authorization } },
        set: (key: string, value: unknown) => state.set(key, value),
        get: (key: string) => state.get(key),
      },
      rawInput: { request, response: { setHeader: jest.fn() } },
    });
    const routed = await runStage(stage, 'router');
    const output = routed?.output ?? (await runStage(stage, 'handleDeleteSession'))?.output;
    return { output, transportService };
  }

  function notificationsOf(terminated: Set<string>, ended: Set<string>) {
    return {
      terminateSession: (sessionId: string) => terminated.add(sessionId),
      terminationEpoch: () => undefined,
      isSessionTerminated: (sessionId: string) => terminated.has(sessionId),
      unmarkTerminated: (sessionId: string) => {
        terminated.delete(sessionId);
        ended.delete(sessionId);
      },
      markSessionEnded: (sessionId: string) => terminated.has(sessionId) && ended.add(sessionId),
      isSessionEnded: (sessionId: string) => ended.has(sessionId),
      sessionEndSettled: () => Promise.resolve(),
    };
  }

  it('answers 404 SESSION_NOT_FOUND, as for an unknown id, and touches nothing', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);

    const first = await deleteThroughStages(notifications);
    const second = await deleteThroughStages(notifications);

    expect(first.output).toMatchObject({ status: 204 });
    expect(second.output).toMatchObject(SESSION_NOT_FOUND);
    expect(second.transportService.destroyTransporter).not.toHaveBeenCalled();
    expect(second.transportService.deleteStoredSession).not.toHaveBeenCalled();
  });

  it('clears the skill state of an ended session again, since a save in flight can have written it back', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);
    const skillSession = { endSession: jest.fn().mockResolvedValue(undefined) };

    await deleteThroughStages(notifications, undefined, skillSession);
    const second = await deleteThroughStages(notifications, undefined, skillSession);

    expect(second.output).toMatchObject(SESSION_NOT_FOUND);
    expect(skillSession.endSession).toHaveBeenCalledWith('sess-1');
    expect(second.transportService.destroyTransporter).not.toHaveBeenCalled();
  });

  it('still answers 404 when clearing the skill state again fails', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);
    const skillSession = { endSession: jest.fn().mockRejectedValue(new Error('store unavailable')) };

    await deleteThroughStages(notifications);
    const second = await deleteThroughStages(notifications, undefined, skillSession);

    expect(second.output).toMatchObject(SESSION_NOT_FOUND);
  });

  it('answers 404 after a DELETE that found no transport left to close', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);

    const first = await deleteThroughStages(notifications, (transportService) =>
      transportService.destroyTransporter.mockRejectedValue(
        new InvalidTransportSessionError('Invalid session: cannot destroy non-existent transporter.'),
      ),
    );
    const second = await deleteThroughStages(notifications);

    expect(first.output).toMatchObject({ status: 204 });
    expect(second.output).toMatchObject(SESSION_NOT_FOUND);
  });

  it('lets a DELETE try again when the first could not tell whether a transport still runs', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);

    const first = await deleteThroughStages(notifications, (transportService) =>
      transportService.destroyTransporter.mockRejectedValue(new Error('bus lookup failed: connection reset')),
    );
    expect(first.output).toMatchObject({ status: 204 });
    expect(ended.has('sess-1')).toBe(false);

    const second = await deleteThroughStages(notifications);
    expect(second.output).toMatchObject({ status: 204 });
    expect(second.transportService.destroyTransporter).toHaveBeenCalledTimes(2);
    expect(ended.has('sess-1')).toBe(true);
  });

  it('never lets a slow DELETE record the end of a later termination that is still unconfirmed', async () => {
    const service = new NotificationService({
      logger: { child: () => ({ verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) },
      providers: { cleanupSession: jest.fn() },
      resources: { subscribe: () => () => undefined },
      tools: { subscribe: () => () => undefined },
      prompts: { subscribe: () => () => undefined },
    } as never);
    const notifications = service as unknown as Record<string, (sessionId: string) => unknown>;
    let finishFirstCleanup: () => void = () => undefined;
    let firstStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (firstStarted = resolve));

    const first = deleteThroughStages(notifications, (transportService) =>
      transportService.destroyTransporter.mockImplementationOnce(() => {
        firstStarted();
        return new Promise<void>((resolve) => (finishFirstCleanup = resolve));
      }),
    );
    await started;
    service.unmarkTerminated('sess-1');
    const second = await deleteThroughStages(notifications, (transportService) =>
      transportService.endSessionOnOtherInstances.mockRejectedValue(
        new SessionEndUnconfirmedError('1 of 1 other instances', 5, 'no answer', 'timed-out'),
      ),
    );
    finishFirstCleanup();

    expect(second.output).toMatchObject({ status: 503 });
    expect((await first).output).toMatchObject({ status: 204 });
    expect(service.isSessionEnded('sess-1')).toBe(false);
    const retry = await deleteThroughStages(notifications);
    expect(retry.output).toMatchObject({ status: 204 });
    expect(retry.transportService.endSessionOnOtherInstances).toHaveBeenCalled();
    expect(service.isSessionEnded('sess-1')).toBe(true);
  });

  it('ends a session re-initialized after its DELETE again', async () => {
    const terminated = new Set<string>();
    const ended = new Set<string>();
    const notifications = notificationsOf(terminated, ended);

    await deleteThroughStages(notifications);
    notifications.unmarkTerminated('sess-1');
    const again = await deleteThroughStages(notifications);

    expect(again.output).toMatchObject({ status: 204 });
  });
});

describe('http:request applyDeleteNodeHeaders', () => {
  const originalMode = process.env['FRONTMCP_DEPLOYMENT_MODE'];

  afterEach(() => {
    if (originalMode === undefined) delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    else process.env['FRONTMCP_DEPLOYMENT_MODE'] = originalMode;
    resetRuntimeContext();
  });

  it('names this node, the session owner, in X-FrontMCP-Machine-Id when distributed', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
    resetRuntimeContext();
    const { stage, response } = createStage({ token: '' }, transportServiceStub());

    await runStage(stage, 'applyDeleteNodeHeaders');

    expect(response.setHeader).toHaveBeenCalledWith('X-FrontMCP-Machine-Id', getMachineId());
  });

  it('sets no machine-id header outside distributed deployments', async () => {
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    resetRuntimeContext();
    const { stage, response } = createStage({ token: '' }, transportServiceStub());

    await runStage(stage, 'applyDeleteNodeHeaders');

    expect(response.setHeader).not.toHaveBeenCalled();
  });
});
