/**
 * A session's stored events keep the plain stream names, so a client can resume its streams on every FrontMCP release
 * that shares the store: before and after an update, after a rollback, and on instances that run side by side.
 */
import {
  WebStandardStreamableHTTPServerTransport,
  type EventId,
  type EventStore,
  type JSONRPCMessage,
} from '@frontmcp/protocol';

import { MemoryEventStore } from '../memory.event-store';
import { createPlainNamesEventStore } from '../plain-names.event-store';
import { createSessionScopedEventStore } from '../session-scoped.event-store';

const SESSION = 'session-1';
const note = (data: string): JSONRPCMessage => ({
  jsonrpc: '2.0',
  method: 'notifications/message',
  params: { level: 'info', data },
});

/** The store as the transport has it, and as a release that gives it the plain names itself. */
const storeOf = (shared: EventStore, sessionId = SESSION) =>
  createPlainNamesEventStore(createSessionScopedEventStore(shared, sessionId), sessionId);
const storeOfOtherRelease = (shared: EventStore, sessionId = SESSION) =>
  createSessionScopedEventStore(shared, sessionId);

const requestOf = (body: object, headers: Record<string, string> = {}, sessionId = SESSION) =>
  new Request('http://localhost/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId,
      ...headers,
    },
    body: JSON.stringify(body),
  });

async function transportOf(eventStore: EventStore, sessionId = SESSION) {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId, eventStore });
  transport.onmessage = () => undefined;
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'client', version: '1' } };
  await transport.handleRequest(requestOf({ jsonrpc: '2.0', id: 1, method: 'initialize', params }));
  return transport;
}

async function listen(transport: WebStandardStreamableHTTPServerTransport, lastEventId?: EventId, sessionId = SESSION) {
  const headers = { accept: 'text/event-stream', 'mcp-session-id': sessionId };
  const response = await transport.handleRequest(
    new Request('http://localhost/', { headers: lastEventId ? { ...headers, 'last-event-id': lastEventId } : headers }),
  );
  const reader = response.body?.getReader();
  const next = async () => {
    const { value } = (await reader?.read()) ?? {};
    const event = new TextDecoder().decode(value);
    return { id: /^id: (.*)$/m.exec(event)?.[1], data: /"data":"([^"]*)"/.exec(event)?.[1] };
  };
  return { status: response.status, next };
}

describe('createPlainNamesEventStore', () => {
  let shared: MemoryEventStore;

  beforeEach(() => {
    shared = new MemoryEventStore();
  });

  it('stores the events of a session under the plain names, whatever names the MCP SDK gives', async () => {
    const stored = jest.spyOn(shared, 'storeEvent');
    const transport = await transportOf(storeOf(shared));
    await transport.send(note('of the GET stream'));
    // A client of this version of the protocol gets an event at the start of each answer, which it can resume after
    await transport.handleRequest(
      requestOf({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-11-25' }),
    );

    const [ofGet, ofAnswer] = stored.mock.calls.map(([streamId]) => streamId);
    const change = 'The MCP SDK names the streams of a session in another way now: adapt plain-names.event-store.ts';
    if (ofGet !== `${SESSION} _GET_stream` || !/^session-1 [0-9a-f]+$/.test(ofAnswer))
      throw new Error(`${change} (stored: ${ofGet}, ${ofAnswer})`);
  });

  it.each([
    ['that another release stored', storeOfOtherRelease],
    ['that this release stored', storeOf],
  ])('resumes a stream after an event %s, and goes on with it', async (_which, storeOfWriter) => {
    const writer = storeOfWriter(shared);
    const seen = await writer.storeEvent('_GET_stream', note('seen'));
    await writer.storeEvent('_GET_stream', note('missed'));

    const transport = await transportOf(storeOf(shared));
    const { status, next } = await listen(transport, seen);
    expect(status).toBe(200);
    expect(await next()).toMatchObject({ data: 'missed' });
    await transport.send(note('later'));
    expect(await next()).toMatchObject({ data: 'later' });
  });

  it('gives another release the events of a stream that it can resume', async () => {
    const transport = await transportOf(storeOf(shared));
    const { next } = await listen(transport);
    await transport.send(note('seen'));
    const { id } = await next();
    await transport.send(note('missed'));

    const other = storeOfOtherRelease(shared);
    const sent: unknown[] = [];
    const streamId = await other.replayEventsAfter(String(id), {
      send: async (_id, message) => void sent.push(message),
    });
    expect(sent).toEqual([note('missed')]);
    expect(streamId).toBe('_GET_stream');
  });

  it('resumes the stream of an answer', async () => {
    const seen = await storeOfOtherRelease(shared).storeEvent('6f1c9c2e-1f0a-4d53-9f43-0d5a4b7f1f10', note('seen'));
    await storeOfOtherRelease(shared).storeEvent('6f1c9c2e-1f0a-4d53-9f43-0d5a4b7f1f10', note('missed'));

    const { status, next } = await listen(await transportOf(storeOf(shared)), seen);
    expect(status).toBe(200);
    expect(await next()).toMatchObject({ data: 'missed' });
  });

  it('goes on with the stream of the session after an event of another one, or one it does not know', async () => {
    const other = await transportOf(storeOf(shared, 'session-2'), 'session-2');
    const { next } = await listen(other, undefined, 'session-2');
    await other.send(note('of session 2'));
    const { id } = await next();

    for (const eventId of [String(id), '_GET_stream:1', 'unknown', `${SESSION} _GET_stream:x`]) {
      const transport = await transportOf(storeOf(shared));
      const resumed = await listen(transport, eventId);
      await other.send(note('later of session 2'));
      await transport.send(note('of session 1'));

      expect(resumed.status).toBe(200);
      expect(await resumed.next()).toMatchObject({ data: 'of session 1' });
      expect(await listen(transport, eventId)).toMatchObject({ status: 409 });
    }
  });
});
