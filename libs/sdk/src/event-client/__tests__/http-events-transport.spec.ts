/** The events client over HTTP: against a FrontMCP server behind its fetch handler, and against scripted answers. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type EventPublisher } from '../../common';
import { McpStatelessClient, type McpStatelessClientOptions } from '../../transport/mcp-20260728';
import { EventRequestError, EventsNotSupportedError } from '../event-client.errors';
import { EventsClient } from '../events-client';
import type { EventsClientOptions } from '../events-client.types';
import { httpEventsTransport } from '../http-events-transport';

const incident = event({
  name: 'incident.created',
  inputSchema: { region: z.string().meta({ 'x-mcp-header': 'Region' }) },
  payloadSchema: { id: z.string() },
  match: (occurrence, args) => occurrence.data.id.startsWith(args.region),
});

@App({ id: 'desk', name: 'Desk', events: [incident] })
class DeskApp {}

@App({ id: 'plain', name: 'Plain' })
class PlainApp {}

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
  headers: Headers;
}

const json = (body: object, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', ...body }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** An SSE answer of `messages`, which the server leaves open. */
function openSse(messages: object[], signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const text = messages.map((message) => `data: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`).join('');
      controller.enqueue(new TextEncoder().encode(text));
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const announcing = (listChanged?: boolean) => ({
  capabilities: { extensions: { 'io.modelcontextprotocol/events': { listChanged } } },
});

/** An events client of a server that `answer` plays, and the requests that reached it. */
function clientOf(
  answer: (sent: Sent, signal?: AbortSignal | null) => Response | Promise<Response>,
  options: EventsClientOptions = {},
  clientOptions: Partial<McpStatelessClientOptions> = {},
) {
  const requests: Sent[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const sent = { id, method, params, headers: new Headers(init?.headers) };
    requests.push(sent);
    return answer(sent, init?.signal);
  }) as typeof fetch;
  const client = new McpStatelessClient({ url: 'http://events.test/', fetchImpl, ...clientOptions });
  const events = new EventsClient(httpEventsTransport(client), { pollFloorMs: 5, ...options });
  return { events, requests };
}

describe('httpEventsTransport', () => {
  describe('with a FrontMCP server', () => {
    let server: TestFetchServer;
    let publisher: EventPublisher;

    beforeAll(async () => {
      server = await createTestFetchServer({
        info: { name: 'http-events', version: '1.0.0' },
        apps: [DeskApp],
        events: { push: { heartbeatMs: 40 }, poll: { nextPollMs: 10 } },
      });
      publisher = server.instance.getScopes()[0].events?.publisher as EventPublisher;
    });

    afterAll(async () => {
      await server.instance.shutdown();
    });

    const answered =
      (handler = server.handler) =>
      ({ id, method, params, headers }: Sent, signal?: AbortSignal | null) =>
        handler(
          new Request('http://events.test/', {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            signal: signal ?? undefined,
          }),
        );

    it.each(['push', 'poll'] as const)('subscribes by %s, with the marked argument in a header', async (delivery) => {
      const { events, requests } = clientOf(answered());

      const subscription = await events.subscribe('incident.created', { region: 'eu' }, { delivery });
      await publisher.publish(incident, { id: 'us-1' });
      await publisher.publish(incident, { id: `eu-${delivery}` });
      const { value } = await subscription[Symbol.asyncIterator]().next();
      await events.close();

      expect(value.data).toEqual({ id: `eu-${delivery}` });
      expect(requests.slice(0, 2).map(({ method }) => method)).toEqual(['server/discover', 'events/list']);
      expect(requests[2].headers.get('mcp-param-region')).toBe('eu');
    });

    it('holds a quiet stream past the deadline of a request, as its heartbeats come', async () => {
      const { events, requests } = clientOf(answered(), {}, { requestTimeoutMs: 60 });

      const subscription = await events.subscribe('incident.created', { region: 'late' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await publisher.publish(incident, { id: 'late-1' });
      const { value } = await subscription[Symbol.asyncIterator]().next();
      await events.close();

      expect(value.data).toEqual({ id: 'late-1' });
      expect(requests.filter(({ method }) => method === 'events/stream')).toHaveLength(1);
    });

    it('refuses with the code of the server', async () => {
      const { events } = clientOf(answered());

      const refusals = ['push', 'poll'].map((delivery) =>
        events.subscribe('no.event', {}, { delivery: delivery as 'push' }).catch((error: unknown) => error),
      );

      for (const refusal of await Promise.all(refusals)) {
        expect(refusal).toBeInstanceOf(EventRequestError);
        expect(refusal).toMatchObject({ rpcCode: -32023, data: { kind: 'event' } });
      }
    });

    it('sends no events request to a server without events', async () => {
      const plain = await createTestFetchServer({ info: { name: 'plain', version: '1.0.0' }, apps: [PlainApp] });
      const { events, requests } = clientOf(answered(plain.handler));

      await expect(events.subscribe('incident.created')).rejects.toBeInstanceOf(EventsNotSupportedError);
      await plain.instance.shutdown();

      expect(requests.map(({ method }) => method)).toEqual(['server/discover']);
    });
  });

  const active = (heartbeatMs: number) => ({
    method: 'notifications/events/active',
    params: { cursor: 'c0', truncated: false, heartbeatMs },
  });
  const listed = (header?: string) => {
    const region = { type: 'string', ...(header && { 'x-mcp-header': header }) };
    const inputSchema = { type: 'object', properties: { region } };
    return { events: [{ name: 'incident', delivery: ['push'], inputSchema, payloadSchema: {} }] };
  };

  it('lists the events again when the headers of a stream are refused, and opens it with the new ones', async () => {
    let lists = 0;
    const { events, requests } = clientOf(({ id, method, headers }, signal) => {
      if (method === 'server/discover') return json({ id, result: announcing() });
      if (method === 'events/list') return json({ id, result: listed(++lists > 1 ? 'Region' : undefined) });
      if (headers.has('mcp-param-region')) return openSse([active(60_000)], signal);
      return json({ id, error: { code: -32020, message: 'Header mismatch' } }, 400);
    });

    await events.subscribe('incident', { region: 'eu' });
    await events.close();

    expect(requests.map(({ method }) => method)).toEqual([
      'server/discover',
      'events/list',
      'events/stream',
      'events/list',
      'events/stream',
    ]);
  });

  it('goes on after the final result of a stream, though the server leaves the connection open', async () => {
    const { events, requests } = clientOf(({ id, method }, signal) => {
      if (method === 'server/discover') return json({ id, result: announcing() });
      if (method === 'events/list') return json({ id, result: listed() });
      return openSse([active(60_000), { id, result: { resultType: 'complete' } }], signal);
    });

    await events.subscribe('incident');
    while (requests.filter(({ method }) => method === 'events/stream').length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await events.close();

    expect(requests.at(-1)?.params['cursor']).toBe('c0');
  });

  it('gives up a stream with an event larger than the limit of the client', async () => {
    const { events } = clientOf(
      ({ id, method }, signal) => {
        if (method === 'server/discover') return json({ id, result: announcing() });
        if (method === 'events/list') return json({ id, result: listed() });
        return openSse([{ method: 'notifications/events/event', params: { data: 'x'.repeat(3_000) } }], signal);
      },
      {},
      { maxResponseBytes: 2_000 },
    );

    await expect(events.subscribe('incident')).rejects.toThrow('larger than 2000 bytes');
  });

  it('listens for changes of the list with subscriptions/listen', async () => {
    let isFirst = true;
    const onListChanged = jest.fn();
    const { events, requests } = clientOf(
      ({ id, method }, signal) => {
        if (method === 'server/discover') return json({ id, result: announcing(true) });
        if (method === 'events/list') return json({ id, result: listed() });
        const messages = isFirst ? [{ method: 'notifications/events/list_changed' }] : [];
        isFirst = false;
        return openSse([{ method: 'notifications/subscriptions/acknowledged', params: {} }, ...messages], signal);
      },
      { onListChanged },
    );

    await events.list();
    while (onListChanged.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await events.close();

    const listen = requests.find(({ method }) => method === 'subscriptions/listen');
    expect(listen?.params['notifications']).toEqual({ eventsListChanged: true });
    expect(onListChanged).toHaveBeenCalledWith([expect.objectContaining({ name: 'incident' })]);
  });
});
