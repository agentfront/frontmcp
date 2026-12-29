import { setWorkerBindings } from '@frontmcp/utils';

import { FakeNamespace, playWorkerSockets } from '../__test-utils__/worker-platform';
import { createEdgeChangeHub, HubDurableObject } from '../change-hub';

const ALICE = { holder: 'alice', max: 3 };

describe('the hub of a Worker', () => {
  let namespace: FakeNamespace;
  let takeSocketsAway: () => void;
  const hub = createEdgeChangeHub('FRONTMCP_HUB');
  const missed = jest.fn();

  beforeEach(() => {
    jest.useFakeTimers();
    missed.mockClear();
    takeSocketsAway = playWorkerSockets();
    namespace = new FakeNamespace((state) => new HubDurableObject(state));
    setWorkerBindings({ FRONTMCP_HUB: namespace });
  });

  afterEach(() => {
    jest.useRealTimers();
    takeSocketsAway();
    setWorkerBindings({});
  });

  it('hands a change on to those who listen for that server, until they stop', async () => {
    const [first, second, other] = [jest.fn(), jest.fn(), jest.fn()];
    const listeners = [
      hub.listen('desk', ALICE, first, missed),
      hub.listen('desk', ALICE, second, missed),
      hub.listen('shop', ALICE, other, missed),
    ];
    expect(await Promise.all(listeners.map(({ connected }) => connected))).toEqual([true, true, true]);

    await hub.publish('desk', 'one');
    listeners[1].stop();
    await hub.publish('desk', 'two');

    expect(first.mock.calls).toEqual([['one'], ['two']]);
    expect(second.mock.calls).toEqual([['one']]);
    expect(other).not.toHaveBeenCalled();
  });

  it('hands on nothing that a listener says, and ends its side when a listener ends', () => {
    const [ending, other] = [
      { accept: jest.fn(), send: jest.fn(), close: jest.fn(), addEventListener: jest.fn() },
      { accept: jest.fn(), send: jest.fn(), close: jest.fn(), addEventListener: jest.fn() },
    ];
    const object = new HubDurableObject({ acceptWebSocket: jest.fn(), getWebSockets: () => [ending, other] });

    object.webSocketMessage();
    object.webSocketClose(ending);

    expect([ending, other].map(({ send }) => send.mock.calls.length)).toEqual([0, 0]);
    expect(ending.close).toHaveBeenCalledWith(1_000);
    expect(other.close).not.toHaveBeenCalled();
  });

  it('takes as many connections of one holder as it may have, and those of others all the same', async () => {
    const receive = jest.fn();
    const connect = (holder: string) => hub.listen('desk', { holder, max: 2 }, receive, missed);
    const [first] = [connect('alice'), connect('alice')];
    await first.connected;

    expect(await connect('alice').connected).toBe(false);
    expect(await connect('bob').connected).toBe(true);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(namespace.openSockets()).toHaveLength(3);

    first.stop();
    expect(await connect('alice').connected).toBe(true);
  });

  it('is connected to again when it restarted, after a second and then ever less often', async () => {
    const receive = jest.fn();
    await hub.listen('desk', ALICE, receive, missed).connected;

    namespace.isDown = true;
    namespace.evict();
    const askedBefore = namespace.requests.length;
    await jest.advanceTimersByTimeAsync(7_000);
    expect(namespace.requests.length - askedBefore).toBe(3);
    expect(missed).not.toHaveBeenCalled();
    namespace.isDown = false;
    await jest.advanceTimersByTimeAsync(8_000);
    await hub.publish('desk', 'again');

    expect(receive.mock.calls).toEqual([['again']]);
    expect(missed).toHaveBeenCalledTimes(1);
  });

  it('is connected to again when lost connections of the caller no longer count', async () => {
    const receive = jest.fn();
    await hub.listen('desk', { ...ALICE, max: 1 }, receive, missed).connected;
    namespace.evict();
    const other = hub.listen('desk', { ...ALICE, max: 1 }, jest.fn(), missed);
    await jest.advanceTimersByTimeAsync(1_000);
    other.stop();

    await jest.advanceTimersByTimeAsync(2_000);
    await hub.publish('desk', 'again');

    expect(receive.mock.calls).toEqual([['again']]);
  });

  it('is connected to again once when a connection breaks with an error and an end', async () => {
    await hub.listen('desk', ALICE, jest.fn(), missed).connected;

    namespace.openSockets()[0].breakOff();
    await jest.advanceTimersByTimeAsync(10_000);

    expect(namespace.requests).toHaveLength(2);
    expect(namespace.openSockets()).toHaveLength(1);
  });

  it('is asked again by a stream it refused, until another one of the caller ends', async () => {
    const receive = jest.fn();
    const first = hub.listen('desk', { ...ALICE, max: 1 }, jest.fn(), missed);
    await first.connected;
    expect(await hub.listen('desk', { ...ALICE, max: 1 }, receive, missed).connected).toBe(false);

    first.stop();
    await jest.advanceTimersByTimeAsync(1_000);
    await hub.publish('desk', 'heard');

    expect(receive.mock.calls).toEqual([['heard']]);
  });

  it('is asked nothing while nothing changes, however long a stream is open', async () => {
    await hub.listen('desk', ALICE, jest.fn(), missed).connected;
    await jest.advanceTimersByTimeAsync(3_600_000);

    expect(namespace.requests).toHaveLength(1);
    expect(namespace.openSockets()).toHaveLength(1);
  });

  it('is tried again when it was not there at first, and no longer once the stream ended', async () => {
    namespace.isDown = true;
    const listener = hub.listen('desk', ALICE, jest.fn(), missed);
    expect(await listener.connected).toBe(true);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(namespace.requests.length).toBe(2);

    listener.stop();
    await jest.advanceTimersByTimeAsync(120_000);

    expect(namespace.requests.length).toBe(2);
  });

  it('keeps no connection of a stream that ended before it was there', async () => {
    const { connected, stop } = hub.listen('desk', ALICE, jest.fn(), missed);
    stop();
    await connected;

    expect(namespace.requests.length).toBe(1);
    expect(namespace.openSockets()).toEqual([]);
  });

  it.each(['FRONTMCP_HUB', 'DESK_HUB'])('names %s and the way out when the Worker does not have it', (binding) => {
    setWorkerBindings({});

    expect(() => createEdgeChangeHub(binding).assertReady()).toThrow(
      new RegExp(`no Durable Object bound as "${binding}".*FrontMcpHub.* as "${binding}" in wrangler\\.toml`),
    );
  });

  it('refuses a change when it answers an error', async () => {
    setWorkerBindings({
      FRONTMCP_HUB: { idFromName: String, get: () => ({ fetch: async () => new Response(null, { status: 503 }) }) },
    });

    await expect(hub.publish('desk', 'one')).rejects.toThrow('HTTP 503');
  });
});
