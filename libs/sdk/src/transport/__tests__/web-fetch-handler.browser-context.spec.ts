/**
 * Requests to a fetch handler on a browser build without native `AsyncContext` (`#async-context` → the browser
 * implementation), which runs one request at a time: one that arrives while another runs waits for its turn, and
 * touches nothing of the running one until then.
 */
import 'reflect-metadata';

import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type SeenRequest,
  type TestCallers,
} from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, HttpRoute, HttpRouteContext, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

/** What the `meanwhile` tool starts in the middle of its work, without waiting for its end. */
let start: () => void;

@Tool({ name: 'meanwhile', inputSchema: {} })
class MeanwhileTool extends ToolContext {
  async execute(): Promise<{ before: SeenRequest; after: SeenRequest }> {
    const before = await seenRequest(this);
    start();
    // Long enough for the other request to arrive
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { before, after: await seenRequest(this) };
  }
}

@HttpRoute({ method: 'GET', path: '/caller', auth: 'bearer' })
class CallerRoute extends HttpRouteContext {
  async handle() {
    const { caller } = await seenRequest(this);
    return { caller };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [MeanwhileTool, SeenRequestTool],
  providers: [RequestCounter],
  routes: [CallerRoute],
})
class DeskApp {}

describe('requests to a fetch handler on the browser async context', () => {
  let callers: TestCallers;
  let server: TestFetchServer;

  beforeAll(async () => {
    callers = await createTestCallers(['reader', 'publisher']);
    server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: callers.auth,
      logging: { level: LogLevel.Off },
      http: { routes: [{ method: 'GET', path: '/plain', fetch: async () => new Response('plain') }] },
    } as unknown as FrontMcpConfigInput);
  });

  afterAll(() => disposeServers([server]));

  const call = async <T>(name: string, caller: string): Promise<T> => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name, arguments: {} },
      { headers: callers.headersOf(caller) },
    );
    return message.result?.['structuredContent'] as T;
  };

  it('answers two that overlap, each for its own caller', async () => {
    const answers = await Promise.all([
      call<SeenRequest>('seen_request', 'reader'),
      call<SeenRequest>('seen_request', 'publisher'),
    ]);

    expect(answers.map(({ caller, client }) => ({ caller, client }))).toEqual([
      { caller: 'reader', client: 'reader-app/1.0' },
      { caller: 'publisher', client: 'publisher-app/1.0' },
    ]);
  });

  /** The answer to the publisher's `GET` of `path`. */
  const get = async (path: string): Promise<string> => {
    const response = await server.handler(
      new Request(`http://localhost${path}`, { headers: callers.headersOf('publisher') }),
    );
    return response.text();
  };

  it.each([
    {
      what: 'a tool call',
      arrive: async () => (await call<SeenRequest>('seen_request', 'publisher')).caller,
      answer: 'publisher',
    },
    { what: 'a request to an @HttpRoute', arrive: () => get('/caller'), answer: '{"caller":"publisher"}' },
    { what: 'a request to a route of http.routes', arrive: () => get('/plain'), answer: 'plain' },
    { what: 'a readiness probe', arrive: () => get('/readyz'), answer: expect.stringContaining('"status":"ready"') },
  ])('leaves the running request as it is when $what arrives', async ({ arrive, answer }) => {
    let arrived: Promise<string> | undefined;
    start = () => {
      arrived = arrive();
    };

    const { before, after } = await call<{ before: SeenRequest; after: SeenRequest }>('meanwhile', 'reader');

    expect(before.caller).toBe('reader');
    expect(after).toEqual(before);
    expect(await arrived).toEqual(answer);
  });
});
