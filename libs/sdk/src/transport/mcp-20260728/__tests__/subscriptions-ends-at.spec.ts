import { type Scope } from '../../../scope';
import { createSubscriptionStream } from '../subscriptions';

/** A scope whose tool list the test changes by calling `changeTools()`. */
function scopeWithTools(): { scope: Scope; changeTools: () => void; release: jest.Mock } {
  let listener: (() => void) | undefined;
  const release = jest.fn();
  const scope = {
    tools: {
      getCapabilities: () => ({ tools: { listChanged: true } }),
      subscribe: (_filter: unknown, onChange: () => void) => {
        listener = onChange;
        return release;
      },
    },
  } as unknown as Scope;
  return { scope, changeTools: () => listener?.(), release };
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string[]> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk);
  return text.split('\n\n').filter(Boolean);
}

describe('the end of a subscriptions/listen stream (endsAt: the caller credentials expiry)', () => {
  it('carries the notifications before endsAt, then ends and releases its registry listeners', async () => {
    const { scope, changeTools, release } = scopeWithTools();
    const { stream } = createSubscriptionStream({
      scope,
      subscriptionId: 'listen-1',
      requested: { toolsListChanged: true },
      signal: new AbortController().signal,
      keepAliveMs: 0,
      endsAt: Date.now() + 50,
    });

    changeTools();
    const events = await readAll(stream);

    expect(events).toHaveLength(2);
    expect(events[0]).toContain('notifications/subscriptions/acknowledged');
    expect(events[1]).toContain('notifications/tools/list_changed');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('carries nothing that happens once endsAt has passed', async () => {
    const { scope, changeTools } = scopeWithTools();
    const { stream } = createSubscriptionStream({
      scope,
      subscriptionId: 'listen-1',
      requested: { toolsListChanged: true },
      signal: new AbortController().signal,
      keepAliveMs: 0,
      endsAt: Date.now() - 1,
    });

    changeTools();
    const events = await readAll(stream);

    expect(events).toHaveLength(1);
    expect(events[0]).toContain('notifications/subscriptions/acknowledged');
  });

  it('asks mayGoOn before each notification, and ends once it says no', async () => {
    const { scope, changeTools, release } = scopeWithTools();
    const mayGoOn = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const { stream } = createSubscriptionStream({
      scope,
      subscriptionId: 'listen-1',
      requested: { toolsListChanged: true },
      signal: new AbortController().signal,
      keepAliveMs: 0,
      mayGoOn,
    });
    const reading = readAll(stream);

    changeTools();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(release).not.toHaveBeenCalled();
    changeTools();

    expect(await reading).toHaveLength(2);
    expect(mayGoOn).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('stays open without endsAt', async () => {
    const { scope, release } = scopeWithTools();
    const controller = new AbortController();
    const { stream } = createSubscriptionStream({
      scope,
      subscriptionId: 'listen-1',
      requested: { toolsListChanged: true },
      signal: controller.signal,
      keepAliveMs: 0,
    });
    const reading = readAll(stream);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(release).not.toHaveBeenCalled();
    controller.abort();

    expect(await reading).toHaveLength(1);
  });

  it('waits for an endsAt beyond the longest timer delay', () => {
    jest.useFakeTimers();
    try {
      const { scope, release } = scopeWithTools();
      createSubscriptionStream({
        scope,
        subscriptionId: 'listen-1',
        requested: { toolsListChanged: true },
        signal: new AbortController().signal,
        keepAliveMs: 0,
        endsAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });

      jest.advanceTimersByTime(25 * 24 * 60 * 60 * 1000);
      expect(release).not.toHaveBeenCalled();
      jest.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
