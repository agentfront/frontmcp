import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { EVENTS_ERROR_CODES, type SubscribeEventResult } from '@frontmcp/protocol';
import { generateStandardWebhookSecret, getRuntimeContext } from '@frontmcp/utils';

import { holdSecondWriteUntil, raceFirstReads } from '../../__test-utils__/helpers/event-subscribe-race.helpers';
import { renewBeforeTerminatedNotice } from '../../__test-utils__/helpers/event-terminated-notice.helpers';
import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, LogLevel, type FrontMcpConfigInput } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { EventForbiddenError, EventSubscribeConflictError, EventUnsupportedError } from '../../errors';
import { type Scope } from '../../scope/scope.instance';
import { type EventReplays } from '../replay/event-replays';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, getRuntimeContext: jest.fn(actual.getRuntimeContext) };
});

const SECRET = generateStandardWebhookSecret();
const ada = { sessionId: 'ada-session', user: { sub: 'ada', iss: 'https://auth.example.com' } };
const asAda = { authInfo: ada, surface: 'mcp' };
const bob = { sessionId: 'bob-session', user: { sub: 'bob', iss: 'https://auth.example.com', roles: ['member'] } };
const asBob = { authInfo: bob, surface: 'mcp' };
const tickets: string[] = [];
/** A cursor the ticket upstream no longer holds: reading from it answers `truncated`. */
const CUT_CURSOR = 'cut';

const ticketUpdated = event({
  name: 'ticket.updated',
  inputSchema: { queue: z.string().default('all') },
  payloadSchema: { ticketId: z.string() },
  check(_args, cursor) {
    if (cursor === null) return { events: [], cursor: String(tickets.length) };
    if (cursor === CUT_CURSOR) return { events: [], cursor: String(tickets.length), truncated: true };
    const position = Number(cursor);
    return {
      events: tickets.slice(position).map((ticketId) => ({ data: { ticketId } })),
      cursor: String(tickets.length),
    };
  },
});
const orderShipped = event({ name: 'order.shipped', payloadSchema: { orderId: z.string() } });
const audits: string[] = [];
const auditAuthorize = jest.fn();
/** An event with check() whose own `authorize()` guards it. */
const auditRecorded = event({
  name: 'audit.recorded',
  payloadSchema: { auditId: z.string() },
  authorize: auditAuthorize,
  check(_args, cursor) {
    const position = cursor === null ? audits.length : Number(cursor);
    const since = audits.slice(position).map((auditId) => ({ eventId: `evt_${auditId}`, data: { auditId } }));
    return { events: since, cursor: String(audits.length) };
  },
});
const mails: Array<{ owner: string; mailId: string }> = [];
const mailSubscribed = jest.fn();
const mailChecked = jest.fn();
/** An event whose upstream holds the mail of every owner: check() reads that of the subscription it is asked for. */
const mailReceived = event({
  name: 'mail.received',
  payloadSchema: { mailId: z.string() },
  onSubscribe: (_args, subscription) => mailSubscribed(subscription),
  check(_args, cursor, _limits, subscription) {
    mailChecked(subscription);
    const since = mails.slice(cursor === null ? mails.length : Number(cursor));
    const mine = since.filter((mail) => mail.owner === subscription?.subscriber.sub);
    return { events: mine.map(({ mailId }) => ({ data: { mailId } })), cursor: String(mails.length) };
  },
});

@App({ id: 'desk', name: 'Desk', events: [ticketUpdated, orderShipped, auditRecorded, mailReceived] })
class DeskApp {}

interface Delivery {
  subscriptionId: string;
  webhookId: string;
  json: { data: { ticketId: string }; cursor: string | null; eventId: string; name: string; type?: string };
}

describe('webhook subscriptions of an event with check()', () => {
  let scope: Scope;
  let receiver: http.Server;
  let callback: string;
  const deliveries: Delivery[] = [];

  async function startScope(extra: Partial<FrontMcpConfigInput> = {}): Promise<Scope> {
    const { instance } = await createTestFetchServer({
      info: { name: 'event-replay-flow', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'local' } as never,
      events: { webhook: { unsafeAllowLocalCallbacks: true }, poll: { nextPollMs: 40 } },
      ...extra,
    });
    const started = instance.getScopes()[0] as Scope;
    const verifier = started.events?.subscriptions?.verifier;
    if (verifier) jest.spyOn(verifier, 'verify').mockResolvedValue({ outcome: 'verified', verifiedAt: Date.now() });
    return started;
  }

  function subscribe(
    path: string,
    extra: Record<string, unknown> = {},
    name = 'ticket.updated',
    ctx: unknown = asAda,
  ): Promise<SubscribeEventResult> {
    const params = { name, delivery: { url: `${callback}/${path}`, secret: SECRET }, ...extra };
    return scope.runFlowForOutput('events:subscribe', {
      request: { method: 'events/subscribe', params } as never,
      ctx,
    });
  }

  async function deliveredTo(subscriptionId: string, count: number): Promise<Delivery[]> {
    const deadline = Date.now() + 4000;
    for (;;) {
      const mine = deliveries.filter((delivery) => delivery.subscriptionId === subscriptionId);
      if (mine.length >= count) return mine;
      if (Date.now() > deadline) throw new Error(`${mine.length} of ${count} deliveries arrived`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  beforeAll(async () => {
    receiver = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        deliveries.push({
          subscriptionId: String(request.headers['x-mcp-subscription-id']),
          webhookId: String(request.headers['webhook-id']),
          json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    scope = await startScope();
  });

  afterAll(async () => {
    await scope.dispose();
    await new Promise((resolve) => receiver.close(resolve));
  });

  it('answers a new subscription with the position of the upstream, then delivers what changes after it', async () => {
    tickets.push('t-before');
    const subscribed = await subscribe('first');

    tickets.push('t-1');
    const [delivery] = await deliveredTo(subscribed.id, 1);

    expect(subscribed).toMatchObject({ cursor: '1', truncated: false });
    expect(delivery.json).toMatchObject({
      eventId: expect.stringMatching(/^evt_/),
      name: 'ticket.updated',
      data: { ticketId: 't-1' },
      cursor: '1',
    });
  });

  it('answers a refresh with the watermark: the position after what the callback acknowledged', async () => {
    const subscribed = await subscribe('watermark');
    const position = Number(subscribed.cursor);
    tickets.push('t-2');
    await deliveredTo(subscribed.id, 1);
    await new Promise((resolve) => setTimeout(resolve, 120));

    const refreshed = await subscribe('watermark', { cursor: '0' });

    expect(refreshed.id).toBe(subscribed.id);
    expect(refreshed).toMatchObject({ cursor: String(position + 1), truncated: false });
    expect(await deliveredTo(subscribed.id, 1)).toHaveLength(1);
  });

  it('keeps what the loop delivered while a refresh verified its callback, and delivers it once', async () => {
    const subscribed = await subscribe('overlap');
    const verifier = scope.events?.subscriptions?.verifier;
    if (!verifier) throw new Error('the scope has no callback verifier');
    jest.spyOn(verifier, 'verify').mockImplementationOnce(async () => {
      tickets.push('t-overlap');
      await deliveredTo(subscribed.id, 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { outcome: 'verified', verifiedAt: Date.now() };
    });

    await subscribe('overlap');
    await new Promise((resolve) => setTimeout(resolve, 200));

    const delivered = deliveries.filter((delivery) => delivery.subscriptionId === subscribed.id);
    expect(delivered.map((delivery) => delivery.json.data.ticketId)).toEqual(['t-overlap']);
    const stored = await scope.events?.subscriptions?.store.get(subscribed.id);
    expect(stored?.replay?.cursor).toBe(String(tickets.length));
  });

  it('goes on where the subscription stood that an earlier version stored under another id', async () => {
    const subscriptions = scope.events?.subscriptions as EventSubscriptions;
    const { store } = subscriptions;
    const { id } = await subscribe('earlier');
    const { keyedAsSent: _keyed, ...stored } = (await store.get(id)) as EventSubscriptionRecord;
    const watermark = String(tickets.length);
    await store.delete(id);
    tickets.push('t-waiting');
    const { principalKey, delivery: held, eventName } = stored;
    const earlier = subscriptions.identityOf(principalKey, held.url, eventName, { queue: 'all' });
    const replay = { ...stored.replay, cursor: watermark, watermark } as EventSubscriptionRecord['replay'];
    // Suspended, so that no turn of the loop reads for it meanwhile
    await store.upsert({ ...stored, ...earlier, replay, active: false });

    const renewed = await subscribe('earlier');
    const [delivery] = await deliveredTo(renewed.id, 1);

    expect(renewed.id).not.toBe(earlier.id);
    expect(delivery.json.data.ticketId).toBe('t-waiting');
  });

  it('leaves nothing of a new subscription whose first read fails, and the one it replaces as it was', async () => {
    const subscriptions = scope.events?.subscriptions as EventSubscriptions;
    const { store } = subscriptions;
    const { id } = await subscribe('first-read');
    const { keyedAsSent: _keyed, ...stored } = (await store.get(id)) as EventSubscriptionRecord;
    await store.delete(id);
    const { principalKey, delivery: held, eventName } = stored;
    const earlier = subscriptions.identityOf(principalKey, held.url, eventName, { queue: 'all' });
    await store.upsert({ ...stored, ...earlier, active: false });
    const before = await store.get(earlier.id);
    const begin = jest.spyOn(scope.events?.replays as EventReplays, 'begin');
    begin.mockRejectedValueOnce(new Error('the outbox is down'));

    await expect(subscribe('first-read')).rejects.toThrow('the outbox is down');

    expect(await store.get(id)).toBeUndefined();
    expect(await store.get(earlier.id)).toEqual(before);
    await expect(subscribe('first-read')).resolves.toMatchObject({ id });
    expect(await store.get(earlier.id)).toBeUndefined();
  });

  it('replays from the cursor of the request for a subscription created with one', async () => {
    const before = tickets.length;
    tickets.push('t-3', 't-4');

    const subscribed = await subscribe('replay', { cursor: String(before) });
    const replayed = await deliveredTo(subscribed.id, 2);

    expect(replayed.map((delivery) => delivery.json.data.ticketId)).toEqual(['t-3', 't-4']);
    expect(replayed.every((delivery) => delivery.json.cursor === String(before))).toBe(true);
    expect(subscribed.truncated).toBe(false);
  });

  it('replays to a subscription made anew under new webhook-ids, so a receiver takes the events again', async () => {
    const cursor = String(audits.length);
    audits.push('a-replayed');
    const first = await subscribe('replay-anew', { cursor }, 'audit.recorded');
    const [delivered] = await deliveredTo(first.id, 1);
    await scope.runFlowForOutput('events:unsubscribe', {
      request: {
        method: 'events/unsubscribe',
        params: { name: 'audit.recorded', delivery: { url: `${callback}/replay-anew` } },
      },
      ctx: asAda,
    });

    const anew = await subscribe('replay-anew', { cursor }, 'audit.recorded');
    const [, replayed] = await deliveredTo(anew.id, 2);

    expect(anew.id).toBe(first.id);
    expect(replayed.json.eventId).toBe(delivered.json.eventId);
    expect(replayed.webhookId).not.toBe(delivered.webhookId);
  });

  describe('a subscribe that lands while a new subscription reads its upstream', () => {
    /** Hold the first write of a new subscription's position until `release()`. */
    function holdFirstPositionWrite(): { reached: Promise<void>; release: () => void; restore: () => void } {
      const store = scope.events?.subscriptions?.store;
      if (!store) throw new Error('the scope has no subscription store');
      const update = store.update.bind(store);
      let reach = () => undefined as void;
      let release = () => undefined as void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      let holding = true;
      const spy = jest.spyOn(store, 'update').mockImplementation(async (id, patch, revision) => {
        if (holding && revision && typeof patch === 'object' && 'replay' in patch) {
          holding = false;
          reach();
          await released;
        }
        return update(id, patch, revision);
      });
      return { reached, release, restore: () => spy.mockRestore() };
    }

    it('answers the first with what the second stored when both ask the same', async () => {
      const held = holdFirstPositionWrite();
      try {
        const first = subscribe('race-same');
        await held.reached;
        const { deliveryStatus: _status, ...second } = await subscribe('race-same');
        held.release();

        await expect(first).resolves.toEqual(second);
        const stored = await scope.events?.subscriptions?.store.get(second.id);
        expect(second.cursor).toBe(stored?.replay?.watermark);
      } finally {
        held.restore();
      }
    });

    it('answers the first with a conflict when the second asks for something else, and its retry refreshes', async () => {
      const held = holdFirstPositionWrite();
      try {
        const first = subscribe('race-other');
        await held.reached;
        const second = await subscribe('race-other', { ttlMs: 600_000 });
        held.release();

        await expect(first).rejects.toBeInstanceOf(EventSubscribeConflictError);
        const retried = await subscribe('race-other');
        expect(retried).toMatchObject({ id: second.id, cursor: second.cursor });
      } finally {
        held.restore();
      }
    });
  });

  it('answers truncated to both of two concurrent new subscriptions when the first read skipped events', async () => {
    const store = scope.events?.subscriptions?.store;
    if (!store) throw new Error('the scope has no subscription store');
    const spies = [
      raceFirstReads(store),
      holdSecondWriteUntil(store, (stored) => stored?.ready === true && stored.replay !== undefined),
    ];
    try {
      const asked = { cursor: CUT_CURSOR };

      const [first, second] = await Promise.all([subscribe('race-cut', asked), subscribe('race-cut', asked)]);

      expect(first).toEqual(second);
      expect(first.truncated).toBe(true);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('names the subscription onSubscribe was called for to check(), so owners who ask the same get their own', async () => {
    const adas = await subscribe('mail', {}, 'mail.received', asAda);
    const bobs = await subscribe('mail', {}, 'mail.received', asBob);
    const [[adasSubscription], [bobsSubscription]] = mailSubscribed.mock.calls;

    mails.push({ owner: 'ada', mailId: 'm-1' }, { owner: 'bob', mailId: 'm-2' }, { owner: 'ada', mailId: 'm-3' });
    const toAda = await deliveredTo(adas.id, 2);
    const toBob = await deliveredTo(bobs.id, 1);

    expect(toAda.map((delivery) => delivery.json.data)).toEqual([{ mailId: 'm-1' }, { mailId: 'm-3' }]);
    expect(toBob.map((delivery) => delivery.json.data)).toEqual([{ mailId: 'm-2' }]);
    expect(adasSubscription).toMatchObject({ id: adas.id, mode: 'webhook', subscriber: { sub: 'ada' } });
    expect(bobsSubscription).toMatchObject({ id: bobs.id, subscriber: { sub: 'bob', roles: ['member'] } });
    const checkedFor = (id: string) => mailChecked.mock.calls.flat().filter((subscription) => subscription.id === id);
    expect(new Set(checkedFor(adas.id).map((subscription) => JSON.stringify(subscription)))).toEqual(
      new Set([JSON.stringify(adasSubscription)]),
    );
    expect(checkedFor(bobs.id)[0]).toEqual(bobsSubscription);
    expect(mailChecked.mock.calls).toHaveLength(checkedFor(adas.id).length + checkedFor(bobs.id).length);
  });

  it('stops delivering once the subscription is removed', async () => {
    const subscribed = await subscribe('removed');
    await scope.runFlowForOutput('events:unsubscribe', {
      request: {
        method: 'events/unsubscribe',
        params: { name: 'ticket.updated', delivery: { url: `${callback}/removed` } },
      },
      ctx: asAda,
    });

    tickets.push('t-5');
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(deliveries.filter((delivery) => delivery.subscriptionId === subscribed.id)).toEqual([]);
  });

  it('ends a subscription whose owner authorize() refuses when checked again, and reads nothing more for it', async () => {
    const subscribed = await subscribe('audits', {}, 'audit.recorded');
    const store = scope.events?.subscriptions?.store;
    await store?.update(subscribed.id, { lastAuthorizedAt: Date.now() - 3_600_000 });
    auditAuthorize.mockRejectedValue(new EventForbiddenError(EVENTS_ERROR_CODES, 'audit.recorded', 'audits closed'));

    audits.push('a-1');
    const [envelope] = await deliveredTo(subscribed.id, 1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    auditAuthorize.mockReset();

    expect(envelope.json).toEqual({
      type: 'terminated',
      error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } },
    });
    expect(deliveries.filter((delivery) => delivery.subscriptionId === subscribed.id)).toHaveLength(1);
    await expect(store?.get(subscribed.id)).resolves.toBeUndefined();
  });

  it('checks an owner again in a request of theirs', async () => {
    const requests = scope.providers.get(FrontMcpContextStorage);
    const subscribed = await subscribe('audit-check', {}, 'audit.recorded', asBob);
    const checkedAs: unknown[] = [];
    auditAuthorize.mockImplementation(() => void checkedAs.push(requests.getStore()?.authInfo.user?.sub));

    await scope.events?.subscriptions?.store.update(subscribed.id, { lastAuthorizedAt: 0 });
    audits.push('a-checked');
    await deliveredTo(subscribed.id, 1);

    expect(checkedAs).toEqual(['bob']);
    auditAuthorize.mockReset();
    await scope.events?.subscriptions?.store.delete(subscribed.id);
  });

  it('sends its terminated envelope only to the lifetime it ended, not to one subscribed again before it is sent', async () => {
    const subscribed = await subscribe('audits-renewed', {}, 'audit.recorded');
    const store = scope.events?.subscriptions?.store;
    const outbox = scope.events?.outbox;
    if (!store || !outbox) throw new Error('the scope has no subscriptions');
    auditAuthorize.mockRejectedValueOnce(
      new EventForbiddenError(EVENTS_ERROR_CODES, 'audit.recorded', 'audits closed'),
    );
    const ended = await store.update(subscribed.id, { lastAuthorizedAt: Date.now() - 3_600_000 });
    if (!ended) throw new Error('the subscription was not stored');
    const renewed = { ...ended, createdAt: ended.createdAt + 1, lastAuthorizedAt: Date.now() };
    const noticeSettled = renewBeforeTerminatedNotice(outbox, store, renewed);

    audits.push('a-renewed');
    await noticeSettled();

    const envelopes = deliveries.filter(
      (delivery) => delivery.subscriptionId === subscribed.id && delivery.json.type === 'terminated',
    );
    expect(envelopes).toEqual([]);
    await expect(store.get(subscribed.id)).resolves.toMatchObject({ createdAt: renewed.createdAt });
  });

  it('keeps cursor null for an event without check()', async () => {
    await expect(subscribe('plain', {}, 'order.shipped')).resolves.toMatchObject({ cursor: null, truncated: false });
  });

  it('warns at startup that a serverless function cannot poll what it published in another call', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
    const serverless = await startScope({ logging: { level: LogLevel.Warn } });
    jest.mocked(getRuntimeContext).mockImplementation(jest.requireActual('@frontmcp/utils').getRuntimeContext);

    const warned = warn.mock.calls.map((call) => call.map(String).join(' '));
    expect(warned).toContainEqual(expect.stringContaining('events/poll reads published events from the memory'));
    warn.mockRestore();
    await serverless.dispose();
  });

  it('keeps an event with check() off webhook where no loop can run, and says so at startup', async () => {
    jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
    const serverless = await startScope();
    jest.mocked(getRuntimeContext).mockImplementation(jest.requireActual('@frontmcp/utils').getRuntimeContext);
    const events = serverless.events;
    const replayable = events?.findByName('ticket.updated');
    const plain = events?.findByName('order.shipped');
    const refusal = serverless.runFlowForOutput('events:subscribe', {
      request: {
        method: 'events/subscribe',
        params: { name: 'ticket.updated', delivery: { url: `${callback}/serverless`, secret: SECRET } },
      } as never,
      ctx: asAda,
    });

    expect(events?.replays).toBeUndefined();
    expect(events?.deliveryModesOf(replayable as never)).toEqual(['poll']);
    expect(events?.deliveryModesOf(plain as never)).toEqual(['poll', 'webhook']);
    await expect(refusal).rejects.toThrow(EventUnsupportedError);
    await serverless.dispose();
  });
});
