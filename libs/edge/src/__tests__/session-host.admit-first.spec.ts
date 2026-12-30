/** Sessions in a Durable Object: which requests open an object with `admitFirst`, and when its storage is deleted. */
import 'reflect-metadata';

import { App, createWebFetchHandler, FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { createEdgeSessionDurableObject, createEdgeSessionRouter } from '../session-host';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

type Scope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;

const TOKEN = 'desk-token-for-this-test';
const IDLE_MS = 60_000;

let scope: Scope;
let warn: jest.SpyInstance;

beforeAll(async () => {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    auth: { mode: 'static', tokens: [TOKEN] },
    transport: { sessions: { idleTimeoutMs: IDLE_MS } },
  } as never);
  scope = instance.getScopes()[0] as unknown as Scope;
});

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  jest.useRealTimers();
});

/** A Worker with one Durable Object per name; an object's storage outlives the instances `evict()` drops. */
function worker(admitFirst: boolean) {
  const SessionObject = createEdgeSessionDurableObject(
    async () => scope,
    () => undefined,
  );
  const instances = new Map<string, InstanceType<typeof SessionObject>>();
  const stored = new Map<string, Map<string, unknown>>();
  const alarms = new Map<string, number>();
  const setAlarm = jest.fn(async (name: string, time: number) => void alarms.set(name, time));
  const opened: string[] = [];
  const objectOf = (name: string) => {
    let object = instances.get(name);
    if (!object) {
      const rows = stored.get(name) ?? new Map<string, unknown>();
      stored.set(name, rows);
      const storage = {
        get: async (key: string) => rows.get(key),
        put: async (key: string, value: unknown) => void rows.set(key, value),
        deleteAll: async () => rows.clear(),
        setAlarm: (time: number) => setAlarm(name, time),
      };
      object = new SessionObject({ storage }, {});
      instances.set(name, object);
      opened.push(name);
    }
    return object;
  };
  const env = { SESSIONS: { idFromName: (name: string) => name, get: (name: unknown) => objectOf(String(name)) } };
  const handler = createWebFetchHandler(scope, { sessionRouter: createEdgeSessionRouter('SESSIONS', admitFirst) });
  const send = (method: string, { sessionId, token = TOKEN }: { sessionId?: string; token?: string } = {}) =>
    handler(
      new Request('https://worker.example.com/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${token}`,
          ...(sessionId && { 'mcp-session-id': sessionId }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method,
          params:
            method === 'initialize'
              ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'desk', version: '1.0.0' } }
              : {},
        }),
      }),
      undefined,
      env,
    );
  return { send, opened, stored, alarms, setAlarm, objectOf, evict: () => instances.clear() };
}

describe('sessions.admitFirst', () => {
  it('opens an object for an initialize of an admitted caller, and reaches it by the id it issued', async () => {
    const { send, opened } = worker(true);

    const initialized = await send('initialize');
    const sessionId = initialized.headers.get('mcp-session-id') ?? undefined;
    const listed = await send('ping', { sessionId });

    expect(initialized.status).toBe(200);
    expect(opened).toEqual([sessionId]);
    expect(listed.status).toBe(200);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('admitFirst'));
  });

  it('opens none for a caller who is not signed in, for an id it did not issue, or without an initialize', async () => {
    const { send, opened } = worker(true);

    const refused = await send('initialize', { token: 'another-token' });
    const unknown = await send('ping', { sessionId: 'an-id-the-client-chose' });
    const missing = await send('ping');

    expect([refused.status, unknown.status, missing.status]).toEqual([401, 404, 400]);
    expect(await unknown.json()).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32001, message: 'Session not found' },
    });
    expect(opened).toEqual([]);
  });

  it('is off by default: any id opens an object, and one warning names the option', async () => {
    const { send, opened } = worker(false);

    await send('initialize', { sessionId: 'an-id-the-client-chose' });

    expect(opened).toEqual(['an-id-the-client-chose']);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('sessions.admitFirst')]]);
  });
});

describe('the storage of a session', () => {
  it('is deleted once the session went unused for transport.sessions.idleTimeoutMs', async () => {
    const start = Date.now();
    jest.useFakeTimers({ now: start, doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    const { stored, alarms, objectOf, evict, send } = worker(false);
    await send('initialize', { sessionId: 'desk-1' });
    expect(stored.get('desk-1')?.size).toBe(1);
    expect(alarms.get('desk-1')).toBe(start + IDLE_MS * 1.5);

    // An object that stays in memory has a stream open, however long nothing else is asked
    await objectOf('desk-1').alarm();
    await objectOf('desk-1').alarm();
    expect(stored.get('desk-1')?.size).toBe(1);

    evict();
    await objectOf('desk-1').alarm();
    expect(stored.get('desk-1')?.size).toBe(0);
  });

  it('is kept, and the request answered, where no alarm can be set', async () => {
    const { send, setAlarm, stored } = worker(false);
    setAlarm.mockRejectedValue(new Error('Your Durable Object class must have an alarm() handler'));

    const initialized = await send('initialize', { sessionId: 'desk-2' });
    const listed = await send('ping', { sessionId: 'desk-2' });

    expect([initialized.status, listed.status]).toEqual([200, 200]);
    expect(stored.get('desk-2')?.size).toBe(1);
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('alarm()'), expect.any(Error));
  });
});
