/**
 * An `events/stream` that breaks after any of its notifications: a client that opens the next one with the last cursor
 * it got receives every event, and is told of no gap where there is none.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { openRpcStream } from '../../__test-utils__/helpers/open-rpc-stream.helpers';
import { App, event, type EventPublisher } from '../../common';
import { EventsClient, type EventsClientTransport, type EventsStreamNotification } from '../../event-client';

const upstream: string[] = [];

/** The items after a cursor, as an upstream that keeps them all answers. */
function itemsAfter(cursor: string | null, withCursors: boolean) {
  const from = cursor === null ? upstream.length : Number(cursor);
  return {
    events: upstream.slice(from).map((id, index) => ({
      eventId: id,
      data: { id },
      ...(withCursors && { cursor: String(from + index + 1) }),
    })),
    cursor: String(upstream.length),
  };
}

const batchRead = event({
  name: 'batch.read',
  payloadSchema: { id: z.string() },
  check: (_args, cursor) => itemsAfter(cursor, false),
});
const itemsRead = event({
  name: 'items.read',
  payloadSchema: { id: z.string() },
  check: (_args, cursor) => itemsAfter(cursor, true),
});
const messageSent = event({
  name: 'message.sent',
  inputSchema: { room: z.string() },
  payloadSchema: { room: z.string() },
  match: (occurrence, args) => args.room === occurrence.data.room,
});

@App({ id: 'desk', name: 'Desk', events: [batchRead, itemsRead, messageSent] })
class DeskApp {}

const shortName = ({ method }: EventsStreamNotification) => method.replace('notifications/events/', '');
const lastCursorOf = (notifications: EventsStreamNotification[]) => notifications.at(-1)?.params?.['cursor'];
const eventIdsOf = (notifications: EventsStreamNotification[]) =>
  notifications.filter((sent) => shortName(sent) === 'event').map((sent) => String(sent.params?.['eventId']));

describe('an events/stream that breaks', () => {
  let server: TestFetchServer;
  let publisher: EventPublisher;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'event-stream-cursors', version: '1.0.0' },
      apps: [DeskApp],
      events: { push: { heartbeatMs: 50 }, buffer: { maxEvents: 5 } },
    });
    publisher = server.instance.getScopes()[0].events?.publisher as EventPublisher;
  });

  beforeEach(() => {
    upstream.length = 0;
  });

  afterAll(async () => {
    await server.instance.shutdown();
  });

  /** Opens a stream over HTTP and breaks it after `count` notifications. */
  async function readUntilCut(
    params: Record<string, unknown>,
    count: number,
    onceOpen?: () => Promise<void>,
  ): Promise<EventsStreamNotification[]> {
    const stream = await openRpcStream(server, 'events/stream', params);
    if (onceOpen) {
      await stream.until((sent) => sent.length > 0);
      await onceOpen();
    }
    const sent = await stream.until((received) => received.length >= count);
    await stream.close();
    return sent.slice(0, count) as EventsStreamNotification[];
  }

  it.each([
    ['batch.read', 1],
    ['batch.read', 2],
    ['batch.read', 3],
    ['batch.read', 4],
    ['batch.read', 5],
    ['items.read', 1],
    ['items.read', 2],
    ['items.read', 3],
    ['items.read', 4],
    ['items.read', 5],
  ])('loses no event of %s after %i notifications', async (name, count) => {
    upstream.push('evt_a', 'evt_b', 'evt_c');

    const first = await readUntilCut({ name, cursor: '0' }, count);
    const second = await readUntilCut({ name, cursor: lastCursorOf(first) }, 5);

    const missing = ['evt_a', 'evt_b', 'evt_c'].slice(eventIdsOf(first).length);
    expect(first.map(shortName)).toEqual(['active', 'event', 'event', 'event', 'heartbeat'].slice(0, count));
    expect(eventIdsOf(second)).toEqual(expect.arrayContaining(missing));
    // The cursor of each item lets the next stream go on behind it; without one the whole read comes again
    if (name === 'items.read') expect(eventIdsOf(second)).toEqual(missing);
    if (count >= 4) expect(eventIdsOf(second)).toEqual([]);
  });

  it.each([1, 2, 3])('loses no published event after %i notifications', async (count) => {
    const params = { name: 'message.sent', arguments: { room: 'mine' } };
    const [opened] = await readUntilCut({ ...params, cursor: null }, 1);
    const sent = [`evt_${count}_a`, `evt_${count}_b`];
    for (const eventId of sent) await publisher.publish(messageSent, { room: 'mine' }, { eventId });

    const first = await readUntilCut({ ...params, cursor: lastCursorOf([opened]) }, count);
    const second = await readUntilCut({ ...params, cursor: lastCursorOf(first) }, 3);

    expect([...eventIdsOf(first), ...eventIdsOf(second)]).toEqual(sent);
  });

  it('tells no gap to a client that only got heartbeats while events for others were published', async () => {
    const params = { name: 'message.sent', arguments: { room: 'mine' } };
    const publishForOthers = async () => {
      for (let count = 0; count < 8; count++) await publisher.publish(messageSent, { room: 'other' });
    };

    const first = await readUntilCut({ ...params, cursor: null }, 3, publishForOthers);
    const [resumed] = await readUntilCut({ ...params, cursor: lastCursorOf(first) }, 1);

    expect(first.map(shortName)).toEqual(['active', 'heartbeat', 'heartbeat']);
    expect(resumed.params).toMatchObject({ cursor: lastCursorOf(first), truncated: false });
  });

  it('gives the events client every item when each of its streams breaks after two notifications', async () => {
    const definition = { name: 'items.read', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: {} };
    const transport: EventsClientTransport = {
      request: async () => ({ events: [definition] }),
      openStream: async (params, onNotification) => (await readUntilCut(params, 2)).forEach(onNotification),
    };
    upstream.push('evt_a', 'evt_b', 'evt_c');
    const subscription = await new EventsClient(transport, { pollFloorMs: 1 }).subscribe(
      'items.read',
      {},
      { cursor: '0' },
    );

    const taken: string[] = [];
    for await (const { eventId } of subscription) {
      taken.push(eventId);
      if (taken.length === 3) break;
    }

    expect(taken).toEqual(['evt_a', 'evt_b', 'evt_c']);
  });
});
