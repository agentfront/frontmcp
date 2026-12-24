import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createDeferred } from '../../__test-utils__/helpers/async.helpers';
import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type TestCallers,
} from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event, Tool, ToolContext } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { DirectMcpServerImpl } from '../direct-server';
import { type DirectMcpServer } from '../direct.types';

/**
 * Page code (a click, a route change) publishes with `server.events` whenever it likes. A browser build without native
 * `AsyncContext` (`#async-context` → the browser implementation) runs one request at a time, so such a publish waits
 * for its turn, as a call of the server does: what the event runs for its subscribers and readers comes after the
 * request that is running.
 */
jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const browser = { ...actual.getRuntimeContext(), runtime: 'browser', deployment: 'browser' };
  return { ...actual, getRuntimeContext: () => browser };
});

/** What ran, in order: the tool and `match()`, each with the caller of the request it ran in. */
const order: string[] = [];
let toolStarted = createDeferred<void>();
let toolMayGoOn = createDeferred<void>();

const noteAdded = event({
  name: 'note.added',
  payloadSchema: z.object({ text: z.string() }),
  async match(_occurrence, _args, { sub }) {
    order.push(`match for ${sub} as ${(await seenRequest(this)).caller}`);
    return true;
  },
});

@Tool({ name: 'write_report', inputSchema: {} })
class WriteReportTool extends ToolContext {
  async execute() {
    toolStarted.resolve();
    await toolMayGoOn.promise;
    const { caller } = await seenRequest(this);
    order.push(`tool as ${caller}`);
    return { caller };
  }
}

@App({
  id: 'notes',
  name: 'Notes',
  tools: [SeenRequestTool, WriteReportTool],
  events: [noteAdded],
  providers: [RequestCounter],
})
class NotesApp {}

describe('a publish of the page on the browser async-context runtime', () => {
  let callers: TestCallers;
  let host: WebhookHost;
  let served: TestFetchServer;
  let server: DirectMcpServer;

  async function ask(caller: string, method: string, params: Record<string, unknown>) {
    const { message } = await rpc20260728(served.handler, method, params, { headers: callers.headersOf(caller) });
    expect(message.error).toBeUndefined();
    return message.result ?? {};
  }

  /** Publishes from the page while a tool of ben's runs, and lets the tool go on once the publish had its chance. */
  async function publishWhileToolRuns() {
    const report = ask('ben', 'tools/call', { name: 'write_report', arguments: {} });
    await toolStarted.promise;
    const publishing = server.events.publish(noteAdded, { text: 'hello' });
    publishing.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1));
    toolMayGoOn.resolve();
    const { structuredContent } = await report;
    return { report: structuredContent, published: await publishing };
  }

  beforeAll(async () => {
    callers = await createTestCallers(['ada', 'ben']);
    host = await startWebhookHost();
  });

  beforeEach(async () => {
    order.length = 0;
    toolStarted = createDeferred();
    toolMayGoOn = createDeferred();
    host.received.length = 0;
    served = await createTestFetchServer({
      info: { name: 'page-notes', version: '1.0.0' },
      apps: [NotesApp],
      auth: callers.auth,
      events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
    });
    server = new DirectMcpServerImpl(served.instance.getScopes()[0] as Scope);
  });

  afterEach(() => disposeServers([served]));

  afterAll(() => host.close());

  it('serves a webhook subscription after the request that is running', async () => {
    const delivery = { mode: 'webhook', url: host.urlOf('ada'), secret: generateStandardWebhookSecret() };
    await ask('ada', 'events/subscribe', { name: 'note.added', delivery });

    const { report, published } = await publishWhileToolRuns();

    expect(report).toEqual({ caller: 'ben' });
    expect(published).toMatchObject({ matched: 1 });
    expect(order).toEqual(['tool as ben', 'match for ada as ada']);
    expect(host.received.map(({ subscriber }) => subscriber)).toEqual(['ada']);
  });

  it('serves an open stream after the request that is running', async () => {
    const client = await server.connect({ session: { id: 'page', user: { sub: 'ada' } } });
    const subscription = await client.events.subscribe('note.added', {}, { delivery: 'push' });
    const next = subscription[Symbol.asyncIterator]().next();

    const { report } = await publishWhileToolRuns();
    const received = await next;
    await subscription.cancel();
    await client.close();

    expect(report).toEqual({ caller: 'ben' });
    expect(received.value?.data).toEqual({ text: 'hello' });
    expect(order).toEqual(['tool as ben', 'match for ada as ada']);
  });

  it('goes through one object of the server, which a test can spy on', async () => {
    const publish = jest.spyOn(server.events, 'publish');

    await server.events.publish(noteAdded, { text: 'hello' });

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('can be awaited by a tool of the page, which runs without the turn of its request', async () => {
    const delivery = { mode: 'webhook', url: host.urlOf('ada'), secret: generateStandardWebhookSecret() };
    await ask('ada', 'events/subscribe', { name: 'note.added', delivery });
    const unregister = await server.registerTool({
      name: 'add_note',
      execute: async () => {
        const { matched } = await server.events.publish(noteAdded, { text: 'from a tool' });
        return { content: [{ type: 'text', text: `matched ${matched}` }] };
      },
    });

    const { content } = await ask('ben', 'tools/call', { name: 'add_note', arguments: {} });
    unregister();

    expect(content).toEqual([{ type: 'text', text: 'matched 1' }]);
    expect(order).toEqual(['match for ada as ada']);
  });
});
