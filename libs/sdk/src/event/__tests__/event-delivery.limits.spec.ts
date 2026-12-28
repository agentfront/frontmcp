/** The server's own code that runs in an attempt of a delivery, on a long-lived server: one that never ends holds no slot for ever. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import * as utils from '@frontmcp/utils';
import { type OutboundResult } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, Plugin, type FlowCtxOf, type FrontMcpConfigInput } from '../../common';
import { PublicMcpError } from '../../errors';
import { EventDeliverHook, EventEndedHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import type EventRegistry from '../event.registry';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), sendOutboundRequest: jest.fn() }));

type HostCode = 'authorize()' | 'a hook of events:deliver' | 'onUnsubscribe()' | 'a hook of events:ended';

const TIMEOUT_MS = 1_000;
const LEASE_MS = TIMEOUT_MS + 30_000;

let hanging: HostCode | undefined;
let mayRead = true;
const hangsIn = async (code: HostCode) => {
  if (hanging === code) await new Promise(() => undefined);
};

const orderCreated = event({ name: 'order.created', payloadSchema: { text: z.string() } });
const reviewPosted = event({
  name: 'review.posted',
  payloadSchema: { text: z.string() },
  async authorize() {
    await hangsIn('authorize()');
    if (!mayRead) throw new PublicMcpError('left the team', 'REVIEW_ACCESS_REVOKED', 403);
  },
  onUnsubscribe: () => hangsIn('onUnsubscribe()'),
});

@Plugin({ name: 'review-audit' })
class ReviewAuditPlugin {
  @EventEndedHook.Did('notifyEnded')
  ended() {
    return hangsIn('a hook of events:ended');
  }

  @EventDeliverHook.Did('loadSubscription')
  async loaded({ state }: FlowCtxOf<'events:deliver'>) {
    if (state.subscription?.eventName === 'review.posted') await hangsIn('a hook of events:deliver');
  }
}

@App({ id: 'reviews', name: 'Reviews', events: [reviewPosted, orderCreated] })
class ReviewsApp {}

describe('the server code in an attempt of a delivery', () => {
  const sendOutbound = jest.mocked(utils.sendOutboundRequest);
  const answered = (status: number): OutboundResult => ({
    answered: true,
    status,
    body: '',
    bodyTruncated: false,
    headers: {},
  });
  const sent = () => sendOutbound.mock.calls.map(([{ url }]) => url.split('/').at(-1));
  let scope: Scope;
  const registry = () => scope.events as EventRegistry & Required<Pick<EventRegistry, 'publisher' | 'subscriptions'>>;

  beforeEach(async () => {
    hanging = undefined;
    mayRead = true;
    sendOutbound.mockReset();
    const { instance } = await createTestFetchServer({
      info: { name: 'reviews', version: '1.0.0' },
      apps: [ReviewsApp],
      plugins: [ReviewAuditPlugin],
      auth: { mode: 'local' },
      events: { webhook: { delivery: { concurrency: 1, timeoutMs: TIMEOUT_MS, backoffMs: 10 } } },
    } as unknown as FrontMcpConfigInput);
    scope = instance.getScopes()[0] as Scope;
    jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'] });
  });

  afterEach(() => jest.useRealTimers());

  async function subscribe(owner: string, eventName: string): Promise<void> {
    const now = Date.now();
    await registry().subscriptions.store.upsert({
      id: `sub_${owner}`,
      principalKey: `principal:${owner}`,
      subscriber: { sub: owner, roles: [], permissions: [], scopes: [], claims: {} },
      eventName,
      arguments: {},
      argumentsKey: '{}',
      delivery: {
        mode: 'webhook',
        url: `https://hooks.example.com/${owner}`,
        secret: utils.generateStandardWebhookSecret(),
      },
      dialect: 'sep-3415',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 3_600_000,
      verifiedAt: now,
      lastAuthorizedAt: now,
      active: true,
      status: {},
    });
  }

  /** Let `ms` pass, with time for the work of the event loop that no timer makes. */
  async function pass(ms: number): Promise<void> {
    for (let step = 0; step < 20; step++) {
      await jest.advanceTimersByTimeAsync(ms / 20);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** The retry of a review to `ada` reaches the code that hangs, and an order for `ben` waits for the only slot. */
  async function hangInRetry(code: HostCode): Promise<void> {
    await subscribe('ada', 'review.posted');
    await subscribe('ben', 'order.created');
    sendOutbound.mockResolvedValueOnce(answered(503));
    sendOutbound.mockResolvedValue(answered(200));
    await registry().publisher.publish(reviewPosted, { text: 'hello' });
    await pass(1);
    expect(sent()).toEqual(['ada']);
    hanging = code;
    mayRead = code === 'authorize()' || code === 'a hook of events:deliver';
    await pass(20);
    await registry().publisher.publish(orderCreated, { text: 'an order' });
    await pass(20);
    expect(sent()).not.toContain('ben');
  }

  it.each<[HostCode, string, number]>([
    ['authorize()', 'the time a callback has', TIMEOUT_MS],
    ['a hook of events:deliver', 'its lease', LEASE_MS],
    ['onUnsubscribe()', 'its lease', LEASE_MS],
    ['a hook of events:ended', 'its lease', LEASE_MS],
  ])('gives the slot back when %s does not end within %s', async (code, _limit, limitMs) => {
    await hangInRetry(code);

    await pass(limitMs);

    expect(sent()).toContain('ben');
  });

  it.each<[HostCode, number]>([
    ['authorize()', TIMEOUT_MS],
    ['a hook of events:deliver', LEASE_MS],
    ['onUnsubscribe()', LEASE_MS],
    ['a hook of events:ended', LEASE_MS],
  ])('does not hold the stop of the server up for ever in %s', async (code, limitMs) => {
    await hangInRetry(code);
    let hasStopped = false;

    void registry()
      .outbox?.stop()
      .then(() => (hasStopped = true));
    await pass(20);
    expect(hasStopped).toBe(false);
    await pass(limitMs);

    expect(hasStopped).toBe(true);
  });

  describe('an attempt that goes on late', () => {
    /** Publish a review whose attempt is held up until `release()` in the read of its subscription. */
    async function heldUp(): Promise<() => void> {
      await subscribe('ada', 'review.posted');
      sendOutbound.mockResolvedValue(answered(200));
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const { store } = registry().subscriptions;
      const record = await store.get('sub_ada');
      jest.spyOn(store, 'get').mockImplementationOnce(async () => {
        await held;
        return record;
      });
      await registry().publisher.publish(reviewPosted, { text: 'hello' });
      return release;
    }

    it('sends nothing after its lease', async () => {
      const release = await heldUp();

      await pass(LEASE_MS);
      await registry().subscriptions.store.delete('sub_ada');
      release();
      await pass(20);

      expect(sent()).toEqual([]);
    });

    it('gives the callback no longer than the lease lasts', async () => {
      const release = await heldUp();

      await pass(LEASE_MS - TIMEOUT_MS / 2);
      release();
      await pass(20);

      expect(sent()).toEqual(['ada']);
      expect(sendOutbound.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(TIMEOUT_MS / 2);
    });
  });
});
