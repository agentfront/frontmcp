/** What the server sends for the events methods, checked with the JSON Schema of the MCP Events extension. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestCallers, type TestCallers } from '../../__test-utils__/helpers/callers.helpers';
import { eventsSchemaProblem, eventStreamProblems } from '../../__test-utils__/helpers/events-schema.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { openRpcStream } from '../../__test-utils__/helpers/open-rpc-stream.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event } from '../../common';

const SERVER_HEARTBEAT_MS = 60_000;

const described = event({
  name: 'a.described',
  title: 'A',
  description: 'An event',
  payloadSchema: { id: z.string() },
});
const titled = event({ name: 'b.titled', title: 'Something titled', payloadSchema: { id: z.string() } });
const named = event({ name: 'c.named', description: '', payloadSchema: { id: z.string() } });
const checkTicket = jest.fn();
const ticketRead = event({ name: 'd.read', payloadSchema: { id: z.string() }, check: checkTicket });

@App({ id: 'wire', name: 'Wire', events: [described, titled, named, ticketRead] })
class WireApp {}

const isActive = ({ method }: JsonRpcMessage) => method === 'notifications/events/active';

describe('the wire format of MCP Events', () => {
  let server: TestFetchServer;
  let callers: TestCallers;
  let host: WebhookHost;

  beforeAll(async () => {
    host = await startWebhookHost();
    callers = await createTestCallers(['ada']);
    server = await createTestFetchServer({
      info: { name: 'events-wire-format', version: '1.0.0' },
      apps: [WireApp],
      auth: callers.auth,
      events: {
        push: { heartbeatMs: SERVER_HEARTBEAT_MS },
        poll: { nextPollMs: 10 },
        webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] },
      },
    });
  });

  beforeEach(() => {
    checkTicket.mockReset().mockReturnValue({ events: [], cursor: '1' });
  });

  afterAll(async () => {
    await server.instance.shutdown();
    await host.close();
  });

  const headers = () => callers.headersOf('ada');
  const call = async (method: string, params: Record<string, unknown>) =>
    (await rpc20260728(server.handler, method, params, { headers: headers() })).message;

  async function grantedHeartbeat(heartbeatMs?: number): Promise<unknown> {
    const stream = await openRpcStream(server, 'events/stream', { name: 'a.described', heartbeatMs }, headers());
    const [active] = await stream.until((sent) => sent.length > 0);
    await stream.close();
    return active.params?.['heartbeatMs'];
  }

  it('describes every event in events/list, by its title or its name when it has no description', async () => {
    const { result } = await call('events/list', {});

    expect(eventsSchemaProblem('ListEventsResult', result)).toBeUndefined();
    const events = result?.['events'] as Array<Record<string, unknown>>;
    expect(events.map(({ name, title, description }) => ({ name, title, description }))).toEqual([
      { name: 'a.described', title: 'A', description: 'An event' },
      { name: 'b.titled', title: 'Something titled', description: 'Something titled' },
      { name: 'c.named', title: undefined, description: 'c.named' },
      { name: 'd.read', title: undefined, description: 'd.read' },
    ]);
  });

  it('answers a poll, and the refusals of one', async () => {
    const event = { eventId: 'evt_1', data: { id: '1' }, cursor: '1' };
    checkTicket.mockReturnValue({ events: [event], cursor: '1' });

    const polled = await call('events/poll', { name: 'd.read', cursor: '0' });
    const unknown = await call('events/poll', { name: 'no.event' });

    expect(polled.result?.['events']).toHaveLength(1);
    expect(eventsSchemaProblem('PollEventsResult', polled.result)).toBeUndefined();
    expect(eventsSchemaProblem('NotFoundError', unknown.error)).toBeUndefined();
  });

  it('streams active first, with the heartbeat interval, and then what the reads give', async () => {
    checkTicket.mockImplementationOnce(() => {
      throw new Error('the upstream is down');
    });
    checkTicket.mockReturnValueOnce({ events: [{ data: { id: '1' } }], cursor: '1', truncated: true });

    const stream = await openRpcStream(server, 'events/stream', { name: 'd.read', cursor: '0' }, headers());
    const sent = await stream.until((messages) => messages.length >= 4);
    await stream.close();

    expect(sent.map(({ method }) => method?.split('/').at(-1))).toEqual(['active', 'error', 'active', 'event']);
    expect(eventStreamProblems(sent)).toEqual([]);
    expect(sent.filter(isActive).map(({ params }) => params?.['heartbeatMs'])).toEqual([
      SERVER_HEARTBEAT_MS,
      SERVER_HEARTBEAT_MS,
    ]);
  });

  it.each([
    [undefined, SERVER_HEARTBEAT_MS],
    [20_000, 20_000],
    [1, 5_000],
    [SERVER_HEARTBEAT_MS * 10, SERVER_HEARTBEAT_MS],
  ])('grants a client that asks for a heartbeat every %s ms one every %i ms', async (asked, granted) => {
    await expect(grantedHeartbeat(asked)).resolves.toBe(granted);
  });

  it('sends the heartbeats at the interval it granted', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'Date'] });
    try {
      const stream = await openRpcStream(
        server,
        'events/stream',
        { name: 'a.described', heartbeatMs: 6_000 },
        headers(),
      );
      await jest.advanceTimersByTimeAsync(18_500);
      const heartbeats = stream.events.filter(({ method }) => method === 'notifications/events/heartbeat');
      await stream.close();

      expect(heartbeats).toHaveLength(3);
      expect(eventStreamProblems(stream.events)).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers a subscribe and its refresh, and sends webhook bodies', async () => {
    const delivery = { mode: 'webhook', url: host.urlOf('ada'), secret: generateStandardWebhookSecret() };

    const first = await call('events/subscribe', { name: 'a.described', delivery });
    await server.instance.getScopes()[0].events?.publisher?.publish(described, { id: '1' });
    await host.holds(1);
    const refreshed = await call('events/subscribe', { name: 'a.described', delivery });

    for (const { result } of [first, refreshed]) {
      expect(eventsSchemaProblem('SubscribeEventsResult', result)).toBeUndefined();
    }
    expect(refreshed.result?.['deliveryStatus']).not.toHaveProperty('failedSince');
    expect(host.received.map(({ body }) => eventsSchemaProblem('WebhookBody', body))).toEqual([undefined]);
  });
});
