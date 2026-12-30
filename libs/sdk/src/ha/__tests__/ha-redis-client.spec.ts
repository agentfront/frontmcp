/**
 * createHaRedisClient (#1503): the HA subscriber of an app's own client is a copy FrontMCP opens,
 * listens to and closes.
 */
import { createHaRedisClient } from '../ha-redis-client';

function nodeRedisClient() {
  return {
    isOpen: true,
    sendCommand: jest.fn(),
    connect: jest.fn(),
    duplicate: jest.fn(),
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
    on: jest.fn(),
    removeListener: jest.fn(),
    close: jest.fn(),
  };
}

describe("createHaRedisClient with the app's node-redis client", () => {
  it("gives the subscriber copy an 'error' listener, which node-redis needs to not throw", () => {
    const copy = nodeRedisClient();
    const appClient = { ...nodeRedisClient(), duplicate: jest.fn(() => copy) };
    const logger = { warn: jest.fn() };

    createHaRedisClient({ client: appClient }, 'ha-subscriber', logger);

    expect(appClient.duplicate).toHaveBeenCalledTimes(1);
    const [event, listener] = copy.on.mock.calls.find(([name]) => name === 'error') ?? [];
    expect(event).toBe('error');
    (listener as (error: Error) => void)(new Error('connection lost'));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[ha-subscriber] Redis connection error: connection lost'),
    );
    // The app's own client gets no listener from FrontMCP
    expect(appClient.on).not.toHaveBeenCalled();
  });

  it('keeps a command and what it carried out of the errors of the subscriber copy', async () => {
    const refusal = Object.assign(new Error('NOAUTH Authentication required'), {
      command: { name: 'subscribe', args: ['mcp:ha:session-42'] },
    });
    const copy = { ...nodeRedisClient(), subscribe: jest.fn(async () => Promise.reject(refusal)) };
    const appClient = { ...nodeRedisClient(), duplicate: jest.fn(() => copy) };

    const subscriber = createHaRedisClient({ client: appClient }, 'ha-subscriber');
    const failure = await Promise.resolve(subscriber.subscribe('mcp:ha:session-42')).catch((error: unknown) => error);

    expect(failure).toMatchObject({ message: 'NOAUTH Authentication required' });
    expect(JSON.stringify(failure)).not.toContain('session-42');
  });

  it("uses the app's client itself for commands, without a listener", () => {
    const appClient = nodeRedisClient();

    createHaRedisClient({ client: appClient }, 'ha');

    expect(appClient.duplicate).not.toHaveBeenCalled();
    expect(appClient.on).not.toHaveBeenCalled();
  });
});
