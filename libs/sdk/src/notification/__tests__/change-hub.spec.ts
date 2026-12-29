import { ServerRequestTokens } from '../../common/tokens';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { ChangeHub, type ChangeHubHost, type ListenerShare, type SharedChange } from '../change-hub';

/** A hub that hands every change on at once, to those who listen under the same name. */
class TestHub implements ChangeHubHost {
  readonly published: Array<{ hub: string; change: string }> = [];
  readonly shares: ListenerShare[] = [];
  private readonly listeners = new Set<{ hub: string; receive: (change: string) => void }>();
  assertReady = () => undefined;
  async publish(hub: string, change: string) {
    this.published.push({ hub, change });
    this.deliver(hub, change);
  }
  deliver(hub: string, change: string) {
    for (const listener of this.listeners) if (listener.hub === hub) listener.receive(change);
  }
  listen(hub: string, share: ListenerShare, receive: (change: string) => void) {
    const listener = { hub, receive };
    this.shares.push(share);
    this.listeners.add(listener);
    return { connected: Promise.resolve(true), stop: () => void this.listeners.delete(listener) };
  }
}

const SHARE = { holder: 'tenant-7:alice', max: 5 };
const RENAMED: SharedChange = { kind: 'resource', uri: 'desk://board' };

describe('the changes of a server that is open in many places', () => {
  const secretBefore = process.env['MCP_SESSION_SECRET'];
  const warn = jest.fn();
  let host: TestHub;
  const placeOf = (name = 'desk', scopeId = 'root') => new ChangeHub(host, { name, scopeId }, { warn });

  const isSettledWithin = async (place: ChangeHub, ms: number) => {
    let isSettled = false;
    void place.settled().then(() => (isSettled = true));
    await jest.advanceTimersByTimeAsync(ms);
    return isSettled;
  };

  beforeEach(() => {
    process.env['MCP_SESSION_SECRET'] = 'change-hub-spec-secret-0123456789abcdef';
    host = new TestHub();
    warn.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
    if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = secretBefore;
  });

  it('are heard by each stream once, which knows its own', async () => {
    const [here, there] = [placeOf(), placeOf()];
    const heard: unknown[] = [];
    here.listen(SHARE, (change, isOwn) => heard.push(['here', change, isOwn]));
    there.listen(SHARE, (change, isOwn) => heard.push(['there', change, isOwn]));

    await here.publish(RENAMED);
    host.deliver(host.published[0].hub, host.published[0].change);

    expect(heard).toEqual([
      ['here', expect.objectContaining(RENAMED), true],
      ['there', expect.objectContaining(RENAMED), false],
    ]);
  });

  it('need MCP_SESSION_SECRET in production, or the server does not start', () => {
    const environmentBefore = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    delete process.env['MCP_SESSION_SECRET'];
    try {
      expect(() => placeOf()).toThrow(/MCP_SESSION_SECRET/);
    } finally {
      process.env['NODE_ENV'] = environmentBefore;
    }
  });

  it('go out together when they are announced in one go, each of them once', async () => {
    const heard = jest.fn();
    placeOf().listen(SHARE, heard);
    const here = placeOf();
    const other: SharedChange = { kind: 'resource', uri: 'desk://other' };

    await Promise.all(
      [RENAMED, other, RENAMED, { kind: 'resource-list' } as const].map((change) => here.publish(change)),
    );
    await here.publish(RENAMED);

    expect(host.published).toHaveLength(2);
    expect(heard.mock.calls.map(([change]) => change)).toEqual([RENAMED, other, { kind: 'resource-list' }, RENAMED]);
  });

  it('go out as they were published when they are events, however many there are in one go', async () => {
    const heard = jest.fn();
    placeOf().listen(SHARE, heard);
    const here = placeOf();
    const eventOf = (eventId: string, subscriptionId?: string): SharedChange => ({
      kind: 'event',
      event: {
        occurrence: { eventId, name: 'order.created', timestamp: '2027-01-01T00:00:00Z', data: {} },
        subscriptionId,
      },
    });
    const events = [eventOf('evt_1', 'sub_1'), eventOf('evt_1', 'sub_2'), eventOf('evt_2')];

    await Promise.all(events.map((change) => here.publish(change)));

    expect(host.published).toHaveLength(1);
    expect(heard.mock.calls.map(([change]) => change)).toEqual(events);
  });

  it('are missed by a stream that the hub refused, which is said once a minute', async () => {
    jest.useFakeTimers();
    host.listen = () => ({ connected: Promise.resolve(false), stop: () => undefined });
    const place = placeOf();

    for (let stream = 0; stream < 3; stream++) {
      expect(await place.listen(SHARE, () => undefined).connected).toBe(false);
    }
    jest.advanceTimersByTime(61_000);
    await place.listen(SHARE, () => undefined).connected;

    expect(warn.mock.calls.map(([message]) => message.match(/refused (\d+)/)?.[1])).toEqual(['1', '3']);
  });

  it('are counted by the hub for each caller, whom it does not learn', () => {
    placeOf().listen(SHARE, () => undefined);

    expect(host.shares).toEqual([{ holder: expect.stringMatching(/^[0-9a-f]{64}$/), max: 5 }]);
  });

  it('stay with the server and the scope they belong to', async () => {
    const heard = jest.fn();
    for (const other of [placeOf('shop'), placeOf('desk', 'admin')]) other.listen(SHARE, heard);

    await placeOf().publish(RENAMED);
    const [{ change }] = host.published;
    await placeOf('shop').publish({ kind: 'resource-list' });
    host.deliver(host.published[1].hub, change);

    expect(heard.mock.calls.map(([{ kind }]) => kind)).toEqual(['resource-list']);
  });

  it('are dropped, counted and named once a minute when this server did not sign them', async () => {
    jest.useFakeTimers();
    const heard = jest.fn();
    placeOf().listen(SHARE, heard);
    await placeOf().publish(RENAMED);
    const [{ hub, change }] = host.published;
    const forged = [JSON.stringify(RENAMED), change.replace('board', 'other'), 'no JSON'];

    for (const message of forged) host.deliver(hub, message);
    jest.advanceTimersByTime(61_000);
    host.deliver(hub, 'no JSON');

    expect(heard).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(([message]) => message.match(/Dropped (\d+)/)?.[1])).toEqual(['1', '3']);
  });

  it('end nothing when the hub is not reached', async () => {
    host.publish = async () => {
      throw new Error('the hub answered HTTP 503');
    };

    await expect(placeOf().publish(RENAMED)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 503'));
  });

  it('hold work without a request up for five seconds at most, and once', async () => {
    jest.useFakeTimers();
    const place = placeOf();
    const reachedHub = [new Promise<void>(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 6_000))];
    host.publish = () => reachedHub.shift() ?? Promise.resolve();

    void place.publish(RENAMED);
    expect(await isSettledWithin(place, 4_999)).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await isSettledWithin(place, 0)).toBe(true);

    void place.publish(RENAMED);
    expect(await isSettledWithin(place, 999)).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await isSettledWithin(place, 0)).toBe(true);
  });

  it('hold nobody up when a request announced them that the platform keeps going', async () => {
    jest.useFakeTimers();
    const kept: Array<Promise<unknown>> = [];
    const request = {
      headers: {},
      [ServerRequestTokens.webCtx]: { waitUntil: (work: Promise<unknown>) => kept.push(work) },
    };
    let takeIt: () => void = () => undefined;
    host.publish = () => new Promise((resolve) => (takeIt = resolve));
    const place = placeOf();

    await new FrontMcpContextStorage().runForHttpRequest(request, 'root', () => void place.publish(RENAMED));

    expect(await isSettledWithin(place, 0)).toBe(true);
    expect(kept).toHaveLength(1);
    takeIt();
    await kept[0];
  });

  it('hold up a stream that opens for two seconds at most', async () => {
    jest.useFakeTimers();
    let isOpen = false;
    let connect: (isTaken: boolean) => void = () => undefined;
    host.listen = () => ({ connected: new Promise((resolve) => (connect = resolve)), stop: () => undefined });
    const missed = jest.fn();
    const { connected } = placeOf().listen(SHARE, () => undefined, missed);
    void connected.then((mayOpen) => (isOpen = mayOpen));

    await jest.advanceTimersByTimeAsync(1_999);
    expect(isOpen).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(isOpen).toBe(true);
    expect(missed).not.toHaveBeenCalled();
    connect(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(missed).toHaveBeenCalledTimes(1);
  });
});
