/**
 * The open streams of a browser build without native `AsyncContext`, which runs one request at a time
 * (`#async-context` → the browser implementation).
 */
import { createMemoryStorage, runRequestExclusive } from '@frontmcp/utils';

import { EventBuffer } from '../poll/event-buffer';
import { type EventStream } from '../stream/event-stream';
import { EVENT_RELAY_CHANNEL, EventStreams } from '../stream/event-streams';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

function occurrence(id: string) {
  return { eventId: id, name: 'order.created', timestamp: '2026-11-10T10:00:00.000Z', data: { id } };
}

describe('EventStreams on the browser async context', () => {
  it('offers events in the order of the buffer when one is relayed while a request publishes another', async () => {
    const storage = createMemoryStorage({ prefix: 'spec:events:' });
    await storage.connect();
    const buffer = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 100 });
    const logger = { child: () => ({ warn: jest.fn() }) } as never;
    const streams = new EventStreams({ buffer, maxPerPrincipal: 100, storage, logger });
    await streams.start();
    const offered: Array<{ id: string; sequence: number }> = [];
    const offer = async (buffered: { occurrence: { eventId: string }; sequence: number }) =>
      void offered.push({ id: buffered.occurrence.eventId, sequence: buffered.sequence });
    streams.add({
      eventName: 'order.created',
      offer,
      offerFromElsewhere: offer,
      onClose: () => undefined,
      close: () => undefined,
    } as unknown as EventStream);

    await runRequestExclusive(async () => {
      await storage.publish(
        EVENT_RELAY_CHANNEL,
        JSON.stringify({ origin: 'another-node', occurrence: occurrence('relayed') }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      await streams.publish(buffer.append(occurrence('published')));
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(offered.map(({ id }) => id).sort()).toEqual(['published', 'relayed']);
    expect(offered.map(({ sequence }) => sequence)).toEqual([1, 2]);
    await streams.stop();
  });
});
