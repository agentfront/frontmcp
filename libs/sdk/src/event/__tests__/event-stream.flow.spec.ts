import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { EVENTS_ERROR_CODES } from '@frontmcp/protocol';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  event,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  type EventType,
  type FlowCtxOf,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpContextStorage } from '../../context';
import {
  EventForbiddenError,
  EventNotFoundError,
  EventResourceExhaustedError,
  EventUnsupportedError,
  InvalidInputError,
} from '../../errors';
import { EventStreamHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type EventStream, type EventStreamNotification } from '../stream/event-stream';

let mockIsEdge = false;
jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), isEdgeRuntime: () => mockIsEdge }));

const ada = { sessionId: 'ada-session', user: { sub: 'ada', iss: 'https://auth.example.com', roles: ['admin'] } };
const bob = { sessionId: 'bob-session', user: { sub: 'bob', iss: 'https://auth.example.com', roles: ['member'] } };
const asAda = { authInfo: ada, surface: 'mcp' };
const asBob = { authInfo: bob, surface: 'mcp' };

const onSubscribe = jest.fn();
const onUnsubscribe = jest.fn();

const orderCreated = event({
  name: 'order.created',
  inputSchema: { status: z.string().optional() },
  payloadSchema: { orderId: z.string(), status: z.string() },
  onSubscribe,
  onUnsubscribe,
  match: (occurrence, args) => args.status === undefined || args.status === occurrence.data.status,
});
const auditLogged = event({ name: 'audit.logged', payloadSchema: { action: z.string() }, authorities: 'admin' });
const webhookOnly = event({ name: 'webhook.only', payloadSchema: { id: z.string() }, delivery: ['webhook'] });
const vaultAuthorize = jest.fn();
/** Guarded twice: the admin profile, then its own `authorize()`. */
const vaultOpened = event({
  name: 'vault.opened',
  payloadSchema: { vaultId: z.string() },
  authorities: 'admin',
  authorize: vaultAuthorize,
});
const allEvents: EventType[] = [orderCreated, auditLogged, webhookOnly, vaultOpened];

const logLines: string[] = [];
/** The session of the request each line was logged in. */
const loggedIn: Array<string | undefined> = [];

/** Keeps what the server logs. */
@LogTransport({ name: 'EventStreamCapture', description: 'Captures log lines' })
class CaptureLogTransport extends LogTransportInterface {
  /** Keeps the message of one log record. */
  log(record: LogRecord): void {
    logLines.push(record.message);
    loggedIn.push(new FrontMcpContextStorage().getStore()?.sessionId);
  }
}

const capturedLogging = { level: LogLevel.Info, enableConsole: false, transports: [CaptureLogTransport] };

interface StreamOverrides {
  name?: string;
  arguments?: Record<string, unknown>;
  cursor?: string | null;
  ctx?: unknown;
  signal?: AbortSignal;
}

async function startScope(extra: Partial<FrontMcpConfigInput> = {}): Promise<Scope> {
  @App({ id: 'shop', name: 'Shop', events: allEvents })
  class ShopApp {}
  const { instance } = await createTestFetchServer({
    info: { name: 'event-stream-flow', version: '1.0.0' },
    apps: [ShopApp],
    authorities: { profiles: { admin: { roles: { any: ['admin'] } } } },
    ...extra,
  });
  return instance.getScopes()[0] as Scope;
}

let nextRequestId = 1;

async function openStream(scope: Scope, overrides: StreamOverrides = {}): Promise<EventStream> {
  const { name = 'order.created', ctx = asAda, signal, ...rest } = overrides;
  const request = { method: 'events/stream' as const, params: { name, ...rest } };
  const { stream } = await scope.runFlowForOutput('events:stream', {
    request,
    ctx,
    requestId: nextRequestId++,
    signal,
  });
  return stream;
}

/** Reads what a stream has queued so far, without waiting for more. */
async function received(stream: EventStream, count: number): Promise<EventStreamNotification[]> {
  const notifications: EventStreamNotification[] = [];
  for await (const notification of stream) {
    notifications.push(notification);
    if (notifications.length === count) break;
  }
  return notifications;
}

describe('events:stream', () => {
  let scope: Scope;
  const open: EventStream[] = [];

  async function opened(overrides: StreamOverrides = {}): Promise<EventStream> {
    const stream = await openStream(scope, overrides);
    open.push(stream);
    return stream;
  }

  beforeAll(async () => {
    scope = await startScope();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    for (const stream of open.splice(0)) stream.close();
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it('offers the events by push, beside poll, on a server in public auth mode', () => {
    expect(scope.events?.performs('push')).toBe(true);
    expect(scope.events?.deliveryModesOf(scope.events.findByName('order.created') as never)).toEqual(['poll', 'push']);
  });

  it('opens a stream that confirms first, then carries what is published for its reader and arguments', async () => {
    const stream = await opened({ arguments: { status: 'paid' } });
    const publisher = scope.events?.publisher;

    await publisher?.publish(orderCreated, { orderId: 'o-1', status: 'refunded' });
    await publisher?.publish(orderCreated, { orderId: 'o-2', status: 'paid' });
    const [active, delivered] = await received(stream, 2);

    expect(active).toEqual({
      method: 'notifications/events/active',
      params: {
        cursor: expect.stringMatching(/^[0-9a-f]{32}\.\d+$/),
        truncated: false,
        heartbeatMs: 25_000,
        _meta: { 'io.modelcontextprotocol/subscriptionId': expect.any(Number) },
      },
    });
    expect(delivered.method).toBe('notifications/events/event');
    expect(delivered.params).toMatchObject({
      eventId: expect.stringMatching(/^evt_/),
      name: 'order.created',
      data: { orderId: 'o-2', status: 'paid' },
      cursor: expect.any(String),
    });
    expect(delivered.params['_meta']).toEqual(active.params['_meta']);
  });

  it('replays from the cursor a poll or an earlier stream gave', async () => {
    const first = await opened();
    const [active] = await received(first, 1);
    await scope.events?.publisher?.publish(orderCreated, { orderId: 'o-3', status: 'paid' });

    const resumed = await opened({ cursor: active.params['cursor'] as string });
    const [, replayed] = await received(resumed, 2);

    expect(replayed.params).toMatchObject({ data: { orderId: 'o-3', status: 'paid' } });
  });

  it('calls onSubscribe when it opens and onUnsubscribe closed when its request ends', async () => {
    const controller = new AbortController();
    const stream = await opened({ arguments: { status: 'lifecycle' }, signal: controller.signal });

    expect(onSubscribe).toHaveBeenCalledWith(
      { status: 'lifecycle' },
      {
        id: expect.stringMatching(/^sub_[0-9a-f]{32}$/),
        name: 'order.created',
        mode: 'push',
        subscriber: expect.objectContaining({ sub: 'ada' }),
      },
    );
    expect(onUnsubscribe).not.toHaveBeenCalled();

    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));

    expect(stream.isClosed).toBe(true);
    expect(onUnsubscribe).toHaveBeenCalledWith(
      { status: 'lifecycle' },
      expect.objectContaining({ mode: 'push' }),
      'closed',
    );
    expect(scope.events?.streams?.size).toBe(0);
  });

  it('ends the stream of a person an ID-JAG named once the entry of their token is not as it was', async () => {
    const issuedTokenState = jest.fn().mockResolvedValue('live');
    const issuing = await startScope();
    Object.assign(issuing.auth, { issuedTokenState });
    const user = { ...ada.user, id_jag: { iss: 'https://acme.idp.example', entry: 'entry-1' } };
    const stream = await openStream(issuing, { ctx: { authInfo: { ...ada, user }, surface: 'mcp' } });
    const notifications = stream[Symbol.asyncIterator]();
    const next = async () => (await notifications.next()).value?.method;

    await issuing.events?.publisher?.publish(orderCreated, { orderId: 'o-1', status: 'paid' });
    expect([await next(), await next()]).toEqual(['notifications/events/active', 'notifications/events/event']);

    issuedTokenState.mockResolvedValue('ended');
    await issuing.events?.publisher?.publish(orderCreated, { orderId: 'o-2', status: 'paid' });
    expect([await next(), await next()]).toEqual(['notifications/events/terminated', undefined]);
    await issuing.dispose();
  });

  it('opens no stream when onSubscribe throws', async () => {
    onSubscribe.mockRejectedValueOnce(new Error('upstream'));

    await expect(openStream(scope)).rejects.toThrow('upstream');

    expect(scope.events?.streams?.size).toBe(0);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('upstream'))],
    [
      'throws',
      () => {
        throw new Error('upstream');
      },
    ],
  ])('logs an onUnsubscribe that %s, in the request of the reader', async (_how, fail) => {
    const logged = await startScope({ logging: capturedLogging });
    logLines.length = 0;
    loggedIn.length = 0;
    onUnsubscribe.mockImplementationOnce(fail);
    const stream = await openStream(logged);

    stream.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(onUnsubscribe).toHaveBeenCalledTimes(1);
    expect(logLines).toEqual([expect.stringContaining('onUnsubscribe of event "order.created" failed')]);
    expect(loggedIn).toEqual(['ada-session']);
    await logged.dispose();
  });

  describe('refusals', () => {
    it('answers what a poll answers: unknown event, mode, authorities, arguments', async () => {
      await expect(openStream(scope, { name: 'order.refunded' })).rejects.toThrow(EventNotFoundError);
      await expect(openStream(scope, { name: 'webhook.only' })).rejects.toThrow(EventUnsupportedError);
      await expect(openStream(scope, { name: 'webhook.only' })).rejects.toMatchObject({
        data: { feature: 'deliveryMode', value: 'push', supported: [] },
      });
      await expect(openStream(scope, { name: 'audit.logged', ctx: asBob })).rejects.toThrow(EventForbiddenError);
      await expect(openStream(scope, { arguments: { status: 7 } })).rejects.toThrow(InvalidInputError);
    });

    it('answers a caller detected as OpenAI with the sketch codes', async () => {
      const asChatGpt = { authInfo: { ...bob, sessionIdPayload: { platformType: 'openai' } }, surface: 'mcp' };

      await expect(openStream(scope, { name: 'audit.logged', ctx: asChatGpt })).rejects.toMatchObject({
        jsonRpcCode: -32012,
      });
    });

    it('refuses one more stream than a caller may hold open', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      const first = await openStream(limited, { arguments: { status: 'one' } });

      const refusal = openStream(limited, { arguments: { status: 'two' } });

      await expect(refusal).rejects.toThrow(EventResourceExhaustedError);
      await expect(refusal).rejects.toMatchObject({ jsonRpcCode: -32025, data: { limit: 'streams', max: 1 } });
      await expect(refusal).rejects.toThrow('open event streams per caller is reached. Close one, then retry.');
      await expect(openStream(limited, { ctx: asBob })).resolves.toBeDefined();
      first.close();
      await limited.dispose();
    });

    it('counts a stream against the limit before its onSubscribe settles, so two opens at once let one through', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      let release: () => void = () => undefined;
      onSubscribe.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));

      const first = openStream(limited, { arguments: { status: 'one' } });
      const second = openStream(limited, { arguments: { status: 'two' } });

      await expect(second).rejects.toThrow(EventResourceExhaustedError);
      release();
      (await first).close();
      await limited.dispose();
    });

    it('frees the slot of a stream whose onSubscribe or onUnsubscribe throws', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      onSubscribe.mockRejectedValueOnce(new Error('provisioning failed'));
      onUnsubscribe.mockImplementationOnce(() => {
        throw new Error('cleanup failed');
      });

      await expect(openStream(limited, { arguments: { status: 'refused' } })).rejects.toThrow('provisioning failed');
      const closedWithThrow = await openStream(limited, { arguments: { status: 'one' } });
      closedWithThrow.close();
      const reopened = await openStream(limited, { arguments: { status: 'two' } });

      expect(limited.events?.streams?.size).toBe(1);
      reopened.close();
      await limited.dispose();
    });

    it('gives each anonymous session of a public server its own share of streams', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      const sessionOf = (sessionId: string) => ({ surface: 'mcp', authInfo: { sessionId, extra: { sessionId } } });
      const first = await openStream(limited, { ctx: sessionOf('anon-one') });

      await expect(openStream(limited, { ctx: sessionOf('anon-one'), arguments: { status: 'two' } })).rejects.toThrow(
        EventResourceExhaustedError,
      );
      const second = await openStream(limited, { ctx: sessionOf('anon-two'), arguments: { status: 'two' } });

      expect(second.principalKey).toBeUndefined();
      first.close();
      second.close();
      await limited.dispose();
    });

    it('counts the anonymous readers of a public server without a session as one owner', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      const anonymous = { surface: 'mcp' };
      const first = await openStream(limited, { ctx: anonymous });

      await expect(openStream(limited, { ctx: anonymous, arguments: { status: 'two' } })).rejects.toThrow(
        EventResourceExhaustedError,
      );
      first.close();
      await limited.dispose();
    });

    it('counts anonymous requests without a verified session as one owner, whatever session id each carries', async () => {
      const limited = await startScope({ events: { subscriptions: { maxPerPrincipal: 1 } } });
      const statelessRequest = (sessionId: string) => ({ surface: 'mcp', authInfo: { sessionId } });
      const first = await openStream(limited, { ctx: statelessRequest('request-1') });

      await expect(
        openStream(limited, { ctx: statelessRequest('request-2'), arguments: { status: 'two' } }),
      ).rejects.toThrow(EventResourceExhaustedError);
      first.close();
      await limited.dispose();
    });

    it('relays nothing through a store whose pub/sub reaches this process alone', async () => {
      const signedIn = await startScope({ auth: { mode: 'local' } as never });

      expect(signedIn.events?.storage?.supportsPubSub()).toBe(true);
      expect(signedIn.events?.streams?.isRelayed).toBe(false);
      await signedIn.dispose();
    });

    describe('says at startup that streams carry what their own process publishes', () => {
      const redis = { host: 'cache.internal' };
      const signsCallersIn = { mode: 'local' } as never;
      const carried = 'Event streams carry what this process publishes.';
      const unrelayed =
        `${carried} events.store.redis is set, but it relays events between processes only with webhook delivery, ` +
        'which is off: ';
      const relayed = '. Then an event published on one process reaches the streams the others hold.';

      it.each([
        [
          'to set events.store.redis, without it',
          {},
          `${carried} With several processes, set events.store.redis so an event published on one reaches the ` +
            'streams the others hold.',
        ],
        [
          'why events.store.redis relays nothing in public auth mode',
          { events: { store: { redis } } },
          `${unrelayed}the server runs in public auth mode, so configure an auth mode that signs callers in${relayed}`,
        ],
        [
          'why events.store.redis relays nothing with webhook delivery off',
          { auth: signsCallersIn, events: { store: { redis }, webhook: { enabled: false } } },
          `${unrelayed}events.webhook.enabled is false, so remove that setting${relayed}`,
        ],
        [
          'both reasons events.store.redis relays nothing',
          { events: { store: { redis }, webhook: { enabled: false } } },
          `${unrelayed}events.webhook.enabled is false, so remove that setting; the server runs in public auth ` +
            `mode, so configure an auth mode that signs callers in${relayed}`,
        ],
      ])('%s', async (_label, extra: Partial<FrontMcpConfigInput>, line) => {
        logLines.length = 0;

        const started = await startScope({ ...extra, logging: capturedLogging });

        expect(logLines.filter((logged) => logged.startsWith(carried))).toEqual([line]);
        await started.dispose();
      });

      it('names `notifications` on a Worker, whose isolates share nothing', async () => {
        logLines.length = 0;
        mockIsEdge = true;
        try {
          await (await startScope({ logging: capturedLogging })).dispose();
        } finally {
          mockIsEdge = false;
        }

        expect(logLines.filter((logged) => logged.startsWith('Event streams carry'))).toEqual([
          'Event streams carry what this isolate publishes. On a Cloudflare Worker, set `notifications` so an event ' +
            'published in one isolate reaches the streams of the others.',
        ]);
      });
    });

    it('refuses an anonymous caller on a server whose auth signs callers in, and lets one stream on a public server', async () => {
      const signedIn = await startScope({ auth: { mode: 'local' } as never });

      await expect(openStream(signedIn, { ctx: { surface: 'mcp' } })).rejects.toThrow(EventForbiddenError);
      const anonymous = await opened({ ctx: { surface: 'mcp' } });

      expect(anonymous.principalKey).toBeUndefined();
      await signedIn.dispose();
    });
  });

  it('ends a stream whose reader lost access, with terminated', async () => {
    jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const admin = await opened({ name: 'audit.logged' });
    const evaluate = jest.spyOn(scope.authoritiesEngine as never, 'evaluate' as never);
    evaluate.mockResolvedValue({ granted: false, deniedBy: 'role revoked' } as never);

    await jest.advanceTimersByTimeAsync(325_000);
    const notifications: EventStreamNotification[] = [];
    for await (const notification of admin) notifications.push(notification);
    jest.useRealTimers();
    evaluate.mockRestore();

    expect(notifications[notifications.length - 1]).toMatchObject({
      method: 'notifications/events/terminated',
      params: { error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } },
    });
  });

  describe("re-running the event's authorize()", () => {
    /** Advance past reauthorizeEveryMs and the heartbeat that checks again, then read what the stream queued. */
    async function afterTheCheck(stream: EventStream, untilClosed: boolean): Promise<EventStreamNotification[]> {
      await jest.advanceTimersByTimeAsync(325_000);
      if (!untilClosed) return [];
      const notifications: EventStreamNotification[] = [];
      for await (const notification of stream) notifications.push(notification);
      return notifications;
    }

    beforeEach(() => {
      jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('is not called again within reauthorizeEveryMs, and is called with the arguments and the reader after it', async () => {
      await opened({ name: 'vault.opened' });
      expect(vaultAuthorize).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(299_000);
      expect(vaultAuthorize).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(26_000);
      expect(vaultAuthorize).toHaveBeenCalledTimes(2);
      expect(vaultAuthorize).toHaveBeenLastCalledWith({}, expect.objectContaining({ sub: 'ada', roles: ['admin'] }));
    });

    it('ends the stream with terminated when it refuses', async () => {
      const stream = await opened({ name: 'vault.opened' });
      vaultAuthorize.mockRejectedValueOnce(new EventForbiddenError(EVENTS_ERROR_CODES, 'vault.opened', 'closed'));

      const notifications = await afterTheCheck(stream, true);

      expect(stream.isClosed).toBe(true);
      expect(notifications[notifications.length - 1]).toMatchObject({
        method: 'notifications/events/terminated',
        params: { error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } },
      });
    });

    it('keeps the stream open when it fails for another reason', async () => {
      const stream = await opened({ name: 'vault.opened' });
      vaultAuthorize.mockRejectedValueOnce(new Error('the upstream timed out'));

      await afterTheCheck(stream, false);

      expect(stream.isClosed).toBe(false);
      expect(vaultAuthorize).toHaveBeenCalledTimes(2);
    });

    it('runs after the authorities, and not at all once they refuse the reader', async () => {
      const stream = await opened({ name: 'vault.opened' });
      await afterTheCheck(stream, false);
      expect(vaultAuthorize).toHaveBeenCalledTimes(2);
      const evaluate = jest.spyOn(scope.authoritiesEngine as never, 'evaluate' as never);
      evaluate.mockResolvedValue({ granted: false, deniedBy: 'role revoked' } as never);

      await afterTheCheck(stream, true);
      evaluate.mockRestore();

      expect(stream.isClosed).toBe(true);
      expect(vaultAuthorize).toHaveBeenCalledTimes(2);
    });
  });

  it('runs the finalize stage of a stream that opened and of one that was refused', async () => {
    const finalized = jest.fn();
    @Plugin({ name: 'stream-finalize' })
    class StreamFinalizePlugin {
      @EventStreamHook.Finally('finalize')
      record(ctx: FlowCtxOf<'events:stream'>) {
        finalized(ctx.rawInput.request?.params.name);
      }
    }
    const audited = await startScope({ plugins: [StreamFinalizePlugin] });

    const stream = await openStream(audited);
    await expect(openStream(audited, { name: 'order.refunded' })).rejects.toThrow(EventNotFoundError);

    expect(finalized.mock.calls).toEqual([['order.created'], ['order.refunded']]);
    stream.close();
    await audited.dispose();
  });

  it('runs the hooks of a plugin, and closes its streams when the server stops', async () => {
    const seen = jest.fn();
    @Plugin({ name: 'stream-audit' })
    class StreamAuditPlugin {
      @EventStreamHook.Did('openStream')
      recordOpen(ctx: FlowCtxOf<'events:stream'>) {
        seen(ctx.state.required.stream.eventName);
      }
    }
    const audited = await startScope({ plugins: [StreamAuditPlugin] });

    const stream = await openStream(audited);
    await audited.dispose();

    expect(seen).toHaveBeenCalledWith('order.created');
    expect(stream.isClosed).toBe(true);
  });

  it('performs no push mode with events.push.enabled: false', async () => {
    const disabled = await startScope({ events: { push: { enabled: false } } });

    expect(disabled.events?.performs('push')).toBe(false);
    expect(disabled.events?.streams).toBeUndefined();
    await expect(openStream(disabled)).rejects.toThrow();
    await disabled.dispose();
  });
});
