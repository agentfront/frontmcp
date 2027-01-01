/** The session ids that reach a session's own object, and the requests that open one. */
import { createSessionId } from '../../auth/session/utils/session-id.utils';
import { forwardToHostedSession, isHostedSessionId, openHostedSession } from '../hosted-session';

const post = (body: string, headers: Record<string, string> = {}) =>
  new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
const message = (method: string) => ({ jsonrpc: '2.0', id: 7, method, params: {} });

describe('openHostedSession', () => {
  const open = jest.fn(async (_request: Request, sessionId: string) => new Response(sessionId));
  const { transport } = openHostedSession(open);

  beforeEach(() => open.mockClear());

  it.each([
    ['an initialize', JSON.stringify(message('initialize'))],
    ['a batch that holds one', JSON.stringify([message('ping'), message('initialize')])],
  ])('opens a session of its own for %s, and hands the request on unread', async (_label, body) => {
    const ids = [
      await (await transport.handleRequest(post(body))).text(),
      await (await transport.handleRequest(post(body))).text(),
    ];

    expect(ids.map(isHostedSessionId)).toEqual([true, true]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(await open.mock.calls[0][0].text()).toBe(body);
  });

  it.each([
    ['a session it does not know', post(JSON.stringify(message('tools/list')), { 'mcp-session-id': 'other' }), 404, 7],
    ['no session', post(JSON.stringify(message('tools/list'))), 400, 7],
    ['a body that is no JSON', post('{'), 400, null],
    ['a GET', new Request('http://localhost/', { headers: { 'mcp-session-id': 'other' } }), 404, null],
  ])('opens none for %s', async (_label, request, status, id) => {
    const answer = await transport.handleRequest(request);

    expect({ status: answer.status, body: await answer.json() }).toMatchObject({
      status,
      body: { jsonrpc: '2.0', id },
    });
    expect(open).not.toHaveBeenCalled();
  });
});

it('hands a request that names a hosted session to the host of the session', async () => {
  const forward = jest.fn(async () => new Response('from the session'));
  const pair = forwardToHostedSession(forward);
  const request = post(JSON.stringify(message('tools/list')));

  expect(await (await pair.forward?.(request))?.text()).toBe('from the session');
  expect(forward).toHaveBeenCalledWith(request);
});

it('tells a hosted session id from any other id', () => {
  const nodeSession = createSessionId('streamable-http', 'token').id;

  expect(['0b9f1c2e-8a43-4b7e-9d55-1f2a3b4c5d6e', nodeSession, ''].map(isHostedSessionId)).toEqual([
    false,
    false,
    false,
  ]);
});
