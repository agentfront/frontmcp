/**
 * A session outlives the restarts of its Durable Object, end to end: the worker's session router, the Durable Object
 * class and the real SDK. Each instance of an object builds a server of its own, as it does in Cloudflare, so only the
 * object's storage carries the session over; its alarm ends a session that is no longer used.
 */
import 'reflect-metadata';

import {
  App,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  Provider,
  ProviderScope,
  Tool,
  ToolContext,
} from '@frontmcp/sdk';

import { createEdgeSessionDurableObject, createEdgeSessionRouter } from '../session-host';
import { SessionStorage, type DurableObjectStorageLike } from '../session-storage';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

/** The sessions whose end the server's provider heard of. */
const endedSessions: string[] = [];

@Provider({ name: 'desk-notes', scope: ProviderScope.GLOBAL })
class DeskNotesProvider {
  onSessionEnd(sessionId: string) {
    endedSessions.push(sessionId);
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], providers: [DeskNotesProvider] })
class DeskApp {}

type Scope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;
type SessionObject = InstanceType<ReturnType<typeof createEdgeSessionDurableObject>>;

const PROTOCOL = '2025-06-18';
const MINUTE_MS = 60_000;
const STARTED_AT = Date.UTC(2027, 0, 4, 9);

const instances: FrontMcpInstance[] = [];
let now = STARTED_AT;

beforeEach(() => {
  now = STARTED_AT;
  endedSessions.length = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(instances.splice(0).map((instance) => instance.shutdown()));
});

/** The storage of one Durable Object, with its alarm. */
class FakeStorage implements DurableObjectStorageLike {
  readonly values = new Map<string, unknown>();
  alarmAt: number | undefined;
  writes = 0;
  /** The next alarm can't be set. */
  isAlarmFailing = false;
  /** Nothing can be deleted by its key. */
  isDeleteFailing = false;
  /** `deleteAll()` stops after this many values and fails, as it can on an object with key-value storage. */
  deletesAtMost: number | undefined;

  async get(key: string) {
    return this.values.get(key);
  }
  async put(key: string, value: unknown) {
    this.writes++;
    this.values.set(key, value);
  }
  async delete(keys: string | string[]) {
    if (this.isDeleteFailing) throw new Error('delete() failed');
    for (const key of [keys].flat()) this.values.delete(key);
  }
  async deleteAll() {
    for (const key of [...this.values.keys()].slice(0, this.deletesAtMost)) this.values.delete(key);
    if (this.deletesAtMost !== undefined) throw new Error('deleteAll() failed');
  }
  async setAlarm(scheduledTime: number) {
    if (this.isAlarmFailing) throw new Error('setAlarm() failed');
    this.writes++;
    this.alarmAt = scheduledTime;
  }
  async deleteAlarm() {
    this.alarmAt = undefined;
  }
}

async function buildScope(idleTimeoutMs?: number | false): Promise<Scope> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'edge-restarts', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    ...(idleTimeoutMs !== undefined && { transport: { sessions: { idleTimeoutMs } } }),
  } as never);
  instances.push(instance);
  return instance.getScopes()[0] as unknown as Scope;
}

interface Platform {
  send(method: 'GET' | 'POST' | 'DELETE', sessionId?: string, body?: unknown): Promise<Response>;
  storageOf(sessionId: string): FakeStorage;
  /** Drops the instances of all objects and keeps their storage, as Cloudflare does with idle ones. */
  evict(): void;
  /** Lets the time pass and runs the alarms that come due, each in the instance of its object. */
  pass(ms: number): Promise<void>;
}

async function startPlatform(settings: { idleTimeoutMs?: number | false } = {}): Promise<Platform> {
  const SessionClass = createEdgeSessionDurableObject(
    () => buildScope(settings.idleTimeoutMs),
    () => undefined,
  );
  const storages = new Map<string, FakeStorage>();
  const running = new Map<string, SessionObject>();
  const storageOf = (name: string): FakeStorage => {
    const storage = storages.get(name) ?? new FakeStorage();
    storages.set(name, storage);
    return storage;
  };
  const objectOf = (name: string): SessionObject => {
    const object = running.get(name) ?? new SessionClass({ storage: storageOf(name) }, env);
    running.set(name, object);
    return object;
  };
  const env = { SESSIONS: { idFromName: (name: string) => name, get: (id: unknown) => objectOf(String(id)) } };
  const handler = createWebFetchHandler(await buildScope(), { sessionRouter: createEdgeSessionRouter('SESSIONS') });

  return {
    storageOf,
    evict: () => running.clear(),
    async pass(ms) {
      const until = now + ms;
      const nextDue = () =>
        [...storages]
          .filter(([, { alarmAt = Infinity }]) => alarmAt <= until)
          .sort(([, a], [, b]) => (a.alarmAt ?? 0) - (b.alarmAt ?? 0))[0];
      for (let due = nextDue(); due; due = nextDue()) {
        const [name, storage] = due;
        now = Math.max(now, storage.alarmAt ?? 0);
        storage.alarmAt = undefined;
        await objectOf(name).alarm();
      }
      now = until;
    },
    send: (method, sessionId, body) =>
      handler(
        new Request('https://worker.example.com/', {
          method,
          headers: {
            accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
            'mcp-protocol-version': PROTOCOL,
            ...(sessionId && { 'mcp-session-id': sessionId }),
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
        undefined,
        env,
      ),
  };
}

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'desk-client', version: '1.0.0' } },
};

async function openSession(platform: Platform): Promise<string> {
  const opened = await platform.send('POST', undefined, initialize);
  expect(opened.status).toBe(200);
  await opened.text();
  return opened.headers.get('mcp-session-id') ?? '';
}

async function statusOf(answer: Promise<Response>): Promise<number> {
  const response = await answer;
  await response.body?.cancel();
  return response.status;
}

describe('the Durable Object of a session, evicted between two requests', () => {
  it('goes on with the session', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);

    platform.evict();
    const listed = await platform.send('POST', sessionId, toolsList);

    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain('"ping"');
  });

  it('answers 404 when an earlier version kept nothing but the owner', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    platform.evict();
    const { values } = platform.storageOf(sessionId);
    for (const key of [...values.keys()]) if (key !== 'frontmcp:session-owner') values.delete(key);

    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
    expect(await statusOf(platform.send('POST', sessionId, initialize))).toBe(200);
  });

  it.each([true, false])('does not bring back a session its owner ended (evicted before: %s)', async (isEvicted) => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    if (isEvicted) platform.evict();

    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(200);

    const storage = platform.storageOf(sessionId);
    expect([storage.values.size, storage.alarmAt]).toEqual([0, undefined]);
    for (const _instance of ['the one that ended it', 'a new one']) {
      expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
      expect(await statusOf(platform.send('POST', sessionId, initialize))).toBe(404);
      expect(await statusOf(platform.send('GET', sessionId))).toBe(404);
      platform.evict();
    }
    expect(storage.values.size).toBe(0);
  });
});

describe('a DELETE of a session whose storage cannot be deleted', () => {
  it('is answered with an error, and can be sent again', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    storage.isDeleteFailing = true;

    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(503);
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(503);

    storage.isDeleteFailing = false;
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(200);
    expect([storage.values.size, storage.alarmAt]).toEqual([0, undefined]);
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(404);
    expect(endedSessions).toEqual([sessionId]);
  });

  it('deletes nothing, so after a restart the session goes on until the DELETE is sent again', async () => {
    const platform = await startPlatform({ idleTimeoutMs: false });
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    const kept = [...storage.values];
    storage.isDeleteFailing = true;
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(503);
    expect([...storage.values]).toEqual(kept);

    storage.isDeleteFailing = false;
    platform.evict();
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(200);
    expect(storage.values.size).toBe(0);
  });

  it('ends the session in its instance, and the alarm deletes it', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    storage.isDeleteFailing = true;
    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(503);

    storage.isDeleteFailing = false;
    await platform.pass(15 * MINUTE_MS);

    expect([storage.values.size, storage.alarmAt]).toEqual([0, undefined]);
  });

  it('leaves nothing of the session when only the rest of the object cannot be deleted', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    storage.deletesAtMost = 0;

    expect(await statusOf(platform.send('DELETE', sessionId))).toBe(200);

    expect(storage.values.size).toBe(0);
  });
});

describe('the alarm of a session', () => {
  it('deletes a session that nobody used for the idle timeout, 30 minutes by default', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);

    await platform.pass(30 * MINUTE_MS);
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
    await platform.pass(30 * MINUTE_MS);
    platform.evict();
    await platform.pass(16 * MINUTE_MS);

    const storage = platform.storageOf(sessionId);
    expect([storage.values.size, storage.alarmAt]).toEqual([0, undefined]);
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
  });

  it('also ends the session in an instance that still runs, whose providers hear of it', async () => {
    const platform = await startPlatform({ idleTimeoutMs: MINUTE_MS });
    const sessionId = await openSession(platform);

    await platform.pass(2 * MINUTE_MS);

    expect(endedSessions).toEqual([sessionId]);
    expect(platform.storageOf(sessionId).values.size).toBe(0);
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
  });

  it('is tried again when the storage could not be deleted', async () => {
    const platform = await startPlatform({ idleTimeoutMs: MINUTE_MS });
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    storage.isDeleteFailing = true;
    await expect(platform.pass(2 * MINUTE_MS)).rejects.toThrow('was not deleted');

    storage.isDeleteFailing = false;
    storage.alarmAt = now;
    await platform.pass(MINUTE_MS);

    expect([storage.values.size, endedSessions]).toEqual([0, [sessionId]]);
  });

  it('keeps a session while its GET stream is open, and for the idle timeout after it closed', async () => {
    const platform = await startPlatform({ idleTimeoutMs: MINUTE_MS });
    const sessionId = await openSession(platform);
    const stream = await platform.send('GET', sessionId);

    await platform.pass(10 * MINUTE_MS);
    await stream.body?.cancel();
    platform.evict();
    await platform.pass(MINUTE_MS - 1);
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
  });

  it('finds a session over that ended but was not deleted, also while a stream of it is open', async () => {
    const storage = new FakeStorage();
    const sessionStorage = new SessionStorage(storage);
    const { owner, state } = await sessionStorage.load(true);
    await owner.save('nour');
    await state.renew(MINUTE_MS);
    storage.isDeleteFailing = true;
    await expect(state.forget()).rejects.toThrow('delete() failed');

    expect(await sessionStorage.isOver(true)).toBe(true);
  });

  it('is set by the next request when it could not be set, which is answered 503', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    now += 20 * MINUTE_MS;
    storage.isAlarmFailing = true;
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(503);

    storage.isAlarmFailing = false;
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
    expect(storage.alarmAt).toBe(now + 15 * MINUTE_MS);
  });

  it('is taken back by the next request when that failed before', async () => {
    const settings: { idleTimeoutMs?: number | false } = {};
    const platform = await startPlatform(settings);
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    settings.idleTimeoutMs = false;
    platform.evict();
    storage.isDeleteFailing = true;
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(503);

    storage.isDeleteFailing = false;
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
    expect(storage.alarmAt).toBeUndefined();
    expect([...storage.values.keys()]).not.toContain('frontmcp:session-expires-at');
  });

  it('comes too late for a request, which then finds the session expired', async () => {
    const platform = await startPlatform({ idleTimeoutMs: MINUTE_MS });
    const sessionId = await openSession(platform);
    platform.evict();
    now += 2 * MINUTE_MS;

    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(404);
    expect(platform.storageOf(sessionId).values.size).toBe(0);
  });

  it('is not set anew by every request', async () => {
    const platform = await startPlatform();
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    const writesToOpen = storage.writes;

    await statusOf(platform.send('POST', sessionId, toolsList));
    now += 14 * MINUTE_MS;
    await statusOf(platform.send('POST', sessionId, toolsList));

    expect(storage.writes).toBe(writesToOpen);
  });

  it('is not set with idleTimeoutMs: false, and one that was set before is taken back', async () => {
    const settings: { idleTimeoutMs?: number | false } = {};
    const platform = await startPlatform(settings);
    const sessionId = await openSession(platform);
    const storage = platform.storageOf(sessionId);
    expect(storage.alarmAt).toBe(STARTED_AT + 15 * MINUTE_MS);

    settings.idleTimeoutMs = false;
    platform.evict();
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);

    expect(storage.alarmAt).toBeUndefined();
    platform.evict();
    now += 24 * 60 * MINUTE_MS;
    expect(await statusOf(platform.send('POST', sessionId, toolsList))).toBe(200);
  });
});
