/**
 * The request the methods of an event run in for an open stream, on Node's AsyncLocalStorage and on the browser async
 * context: one of the reader for each event, which a tool they call runs in too.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { EVENTS_NOTIFICATIONS } from '@frontmcp/protocol';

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
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { openRpcStream } from '../../__test-utils__/helpers/open-rpc-stream.helpers';
import { type OpenSseStream } from '../../__test-utils__/helpers/open-sse-stream.helpers';
import { App, event, Tool, ToolContext } from '../../common';

interface MethodRun {
  method: 'match' | 'transform' | 'check';
  /** The reader the method is asked about. */
  reader?: string;
  /** Which event it is about. */
  text: string;
  /** The request a tool it calls runs in. */
  tool: SeenRequest;
}

const runs: MethodRun[] = [];

const notePosted = event({
  name: 'note.posted',
  payloadSchema: z.object({ text: z.string() }),
  async match({ data: { text } }, _args, { sub: reader }) {
    runs.push({ method: 'match', reader, text, tool: await seenRequest(this) });
    return true;
  },
  async transform(occurrence, _args, { sub: reader }) {
    runs.push({ method: 'transform', reader, text: occurrence.data.text, tool: await seenRequest(this) });
    return occurrence;
  },
});

const feedRead = event({
  name: 'feed.read',
  payloadSchema: z.object({ text: z.string() }),
  async check(_args, cursor, _limits, subscription) {
    const reader = subscription?.subscriber.sub;
    runs.push({ method: 'check', reader, text: String(cursor), tool: await seenRequest(this) });
    const position = Number(cursor ?? 0) + 1;
    return { events: [{ data: { text: String(position) } }], cursor: String(position), nextPollMs: 20 };
  },
});

@Tool({ name: 'post_note', inputSchema: { text: z.string() } })
class PostNoteTool extends ToolContext {
  async execute({ text }: { text: string }) {
    await this.events.publish(notePosted, { text });
    return { posted: text };
  }
}

@App({
  id: 'notes',
  name: 'Notes',
  tools: [SeenRequestTool, PostNoteTool],
  events: [notePosted, feedRead],
  providers: [RequestCounter],
})
class NotesApp {}

const isEvent = (message: JsonRpcMessage) => message.method === EVENTS_NOTIFICATIONS.event;

export function describeEventStreamRequests(runtime: string): void {
  describe(`the methods of an event with open streams (${runtime})`, () => {
    let callers: TestCallers;
    let server: TestFetchServer;
    let stream: OpenSseStream<JsonRpcMessage>;

    beforeAll(async () => {
      callers = await createTestCallers(['reader']);
      server = await createTestFetchServer({
        info: { name: 'event-notes', version: '1.0.0' },
        apps: [NotesApp],
        auth: callers.auth,
      });
    });

    beforeEach(() => {
      runs.length = 0;
    });

    afterEach(() => stream.close());

    afterAll(() => disposeServers([server]));

    async function open(name: string): Promise<void> {
      stream = await openRpcStream(server, 'events/stream', { name }, callers.headersOf('reader'));
      await stream.until((messages) => messages.some(({ method }) => method === EVENTS_NOTIFICATIONS.active));
    }

    async function post(text: string): Promise<void> {
      const call = { name: 'post_note', arguments: { text } };
      const { message } = await rpc20260728(server.handler, 'tools/call', call, {
        headers: callers.headersOf('reader'),
      });
      expect(message.result?.['structuredContent']).toEqual({ posted: text });
    }

    it('run in a request of the reader', async () => {
      await open('note.posted');

      await post('hello');
      await stream.until((messages) => messages.some(isEvent));

      expect(runs.map(({ method }) => method)).toEqual(['match', 'transform']);
      for (const { reader, tool } of runs) {
        expect({ reader, caller: tool.caller, client: tool.client }).toEqual({
          reader: 'reader',
          caller: 'reader',
          client: 'reader-app/1.0',
        });
      }
    });

    it('have the providers of a request once for each event', async () => {
      await open('note.posted');

      await post('first');
      await post('second');
      await stream.until((messages) => messages.filter(isEvent).length === 2);

      const countersOf = (text: string) =>
        new Set(runs.filter((run) => run.text === text).map((run) => run.tool.counter));
      expect(countersOf('first').size).toBe(1);
      expect(countersOf('second').size).toBe(1);
      expect([...countersOf('second')]).not.toEqual([...countersOf('first')]);
    });

    it('run in a request of the reader each time the stream reads again', async () => {
      await open('feed.read');

      await stream.until((messages) => messages.filter(isEvent).length >= 2);

      const checks = runs.slice(0, 2).map(({ method, reader, tool }) => ({ method, reader, caller: tool.caller }));
      expect(checks).toEqual([0, 1].map(() => ({ method: 'check', reader: 'reader', caller: 'reader' })));
    });
  });
}
