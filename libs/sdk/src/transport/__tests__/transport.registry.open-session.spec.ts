/** `TransportService.isSessionOpen`: which session ids a client may go on with. */
import { TransportService } from '../transport.registry';

jest.mock('../transport.local', () => ({
  LocalTransporter: jest
    .fn()
    .mockImplementation((_scope, _key: { sessionId: string }, _res, onDispose?: () => void) => ({
      ready: async () => undefined,
      destroy: async () => onDispose?.(),
    })),
}));
jest.mock('../adapters/transport.streamable-http.adapter', () => ({
  ...jest.requireActual('../adapters/transport.streamable-http.adapter'),
  loadStreamableHttpTransport: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../adapters/transport.sse.adapter', () => ({ loadSseTransport: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../flows/handle.streamable-http.flow', () => ({}));
jest.mock('../flows/handle.sse.flow', () => ({}));
jest.mock('../flows/handle.stateless-http.flow', () => ({}));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), verbose: jest.fn(), debug: jest.fn() };
const response = { setHeader: jest.fn(), write: jest.fn(), end: jest.fn() } as never;

describe('TransportService.isSessionOpen', () => {
  const ended = new Set<string>();
  let service: TransportService;

  beforeEach(() => {
    ended.clear();
    const scope = {
      logger: { ...logger, child: () => logger },
      registryFlows: jest.fn().mockResolvedValue(undefined),
      notifications: {
        registerServer: jest.fn(),
        unregisterServer: jest.fn(),
        terminateSession: (id: string) => ended.add(id),
        isSessionTerminated: (id: string) => ended.has(id),
      },
      metadata: { transport: {} },
    };
    service = new TransportService(scope as never, false);
  });
  afterEach(() => service.destroy());

  /** Give the service a store that holds these sessions. */
  function storeWith(exists: (sessionId: string) => Promise<boolean>): void {
    Object.assign(service, { sessionStore: { exists, set: async () => undefined, delete: async () => undefined } });
  }

  it.each(['streamable-http', 'sse'] as const)(
    'is true for a %s session held here, until it is released',
    async (type) => {
      const transporter = await service.createTransporter(type, '', 'held', response);
      expect(await service.isSessionOpen('', 'held')).toBe(true);
      expect(await service.isSessionOpen('another token', 'held')).toBe(false);

      await transporter.destroy();

      expect(await service.isSessionOpen('', 'held')).toBe(false);
    },
  );

  it('is true for a session of the session store, and false for one it does not hold', async () => {
    storeWith(async (id) => id === 'stored');

    expect(await service.isSessionOpen('', 'stored')).toBe(true);
    expect(await service.isSessionOpen('', 'unknown')).toBe(false);
  });

  it('is false for a session that was ended here while its record is still being deleted', async () => {
    storeWith(async () => true);
    ended.add('ending');

    expect(await service.isSessionOpen('', 'ending')).toBe(false);
  });

  it('is false for a session that was released while the store refused to remove its record', async () => {
    const refuse = async () => Promise.reject(new Error('the store is read-only'));
    Object.assign(service, {
      sessionStore: {
        exists: async () => true,
        get: refuse,
        set: async () => undefined,
        delete: refuse,
        update: refuse,
      },
    });
    const transporter = await service.createTransporter('sse', '', 'left', response);
    expect(await service.isSessionOpen('', 'left')).toBe(true);
    await transporter.destroy();

    expect(await service.isSessionOpen('', 'left')).toBe(false);
    expect(await service.getStoredSession('sse', '', 'left')).toBeUndefined();

    // As an initialize of the id does
    ended.delete('left');
    await service.createTransporter('sse', '', 'left', response);
    expect(await service.isSessionOpen('', 'left')).toBe(true);
  });

  it('ends a session whose transport went away, and not one that another transport here serves', async () => {
    const gone = await service.createTransporter('sse', '', 'gone', response);
    await gone.destroy();
    expect(ended).toEqual(new Set(['gone']));

    const first = await service.createTransporter('streamable-http', 'first', 'two', response);
    await service.createTransporter('streamable-http', 'second', 'two', response);
    await first.destroy();
    expect(ended.has('two')).toBe(false);
  });

  it('is false for a session held here whose record another instance deleted', async () => {
    let stored = true;
    storeWith(async () => stored);
    await service.createTransporter('streamable-http', '', 'shared', response);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await service.isSessionOpen('', 'shared')).toBe(true);

    stored = false;

    expect(await service.isSessionOpen('', 'shared')).toBe(false);
  });

  it('is false when the session store does not answer', async () => {
    storeWith(() => Promise.reject(new Error('the store is down')));

    expect(await service.isSessionOpen('', 'stored')).toBe(false);
  });
});
