/**
 * `initialize` naming an ended session id in the http:request router: a session bound to a token is initialized again
 * under its id (#474); an anonymous session's id is bound to no token, so it is answered 404 and stays ended.
 */
import 'reflect-metadata';

import { FlowControl, httpOutputSchema } from '../../../common';
import HttpRequestFlow from '../http.request.flow';

async function routeInitialize(payload: Record<string, unknown>) {
  const terminated = new Set(['sess-ended']);
  const unmarkTerminated = jest.fn((sessionId: string) => terminated.delete(sessionId));
  const stage = Object.create(HttpRequestFlow.prototype) as HttpRequestFlow & Record<string, unknown>;
  const authorization = {
    token: '',
    session: { id: 'sess-ended', payload: { protocol: 'streamable-http', ...payload } },
  };
  const state = new Map<string, unknown>();
  const request = {
    method: 'POST',
    path: '/',
    headers: {
      'mcp-session-id': 'sess-ended',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    query: {},
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  };
  Object.assign(stage, {
    scope: {
      metadata: { transport: { protocol: 'modern' } },
      notifications: {
        isSessionTerminated: (sessionId: string) => terminated.has(sessionId),
        unmarkTerminated,
      },
    },
    metadata: { outputSchema: httpOutputSchema },
    logger: { verbose: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
    requestId: 'req-1',
    requestStartTime: Date.now(),
    tryGetContext: () => undefined,
    state: {
      required: { verifyResult: { kind: 'authorized', authorization } },
      set: (key: string, value: unknown) => state.set(key, value),
      get: (key: string) => state.get(key),
    },
    rawInput: { request, response: { setHeader: jest.fn() } },
  });
  let output: unknown;
  try {
    await (stage as unknown as { router: () => Promise<void> }).router();
  } catch (error) {
    if (!(error instanceof FlowControl)) throw error;
    output = error.output;
  }
  return { output, unmarkTerminated, terminated, intent: state.get('intent') };
}

describe('http:request router, initialize with an ended session id', () => {
  it('initializes a session bound to a token again under its id', async () => {
    const { output, unmarkTerminated, intent } = await routeInitialize({});

    expect(unmarkTerminated).toHaveBeenCalledWith('sess-ended');
    expect(output).toBeUndefined();
    expect(intent).toBe('streamable-http');
  });

  it.each([
    ['public mode', { authMode: 'public', isPublic: true }],
    ['transparent mode with allowAnonymous', { authMode: 'transparent-anon', isPublic: false }],
  ])('answers 404 for an anonymous session of %s and keeps it ended', async (_mode, payload) => {
    const { output, unmarkTerminated, terminated } = await routeInitialize(payload);

    expect(unmarkTerminated).not.toHaveBeenCalled();
    expect(terminated.has('sess-ended')).toBe(true);
    expect(output).toMatchObject({ status: 404 });
  });
});
