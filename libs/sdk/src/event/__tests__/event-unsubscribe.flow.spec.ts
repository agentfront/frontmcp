import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, Plugin, type FlowCtxOf } from '../../common';
import { EventForbiddenError } from '../../errors';
import { EventUnsubscribeHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import {
  subscriptionWithoutSecrets,
  type EventSubscriptionRecord,
  type EventSubscriptionWithoutSecrets,
} from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const CALLBACK = 'https://hooks.example.com/mcp';
const SECRET = generateStandardWebhookSecret();
const payloadSchema = { orderId: z.string() };

const ada = { sessionId: 'ada-session', user: { sub: 'ada', iss: 'https://auth.example.com' } };
const bob = { sessionId: 'bob-session', user: { sub: 'bob', iss: 'https://auth.example.com' } };
const asAda = { authInfo: ada, surface: 'mcp' };
const asBob = { authInfo: bob, surface: 'mcp' };

const onUnsubscribe = jest.fn();
const removals = jest.fn();
const removedStates = jest.fn<void, [{ subscriptionId?: string; removed?: EventSubscriptionWithoutSecrets }]>();

const orderCreated = event({
  name: 'order.created',
  inputSchema: { status: z.string().optional(), region: z.string().optional() },
  payloadSchema,
  onUnsubscribe,
});

@Plugin({ name: 'removal-audit' })
class RemovalAuditPlugin {
  @EventUnsubscribeHook.Did('removeSubscription')
  recordRemoval(ctx: FlowCtxOf<'events:unsubscribe'>) {
    removals(ctx.rawInput.request.params.name);
  }

  @EventUnsubscribeHook.Did('buildResult')
  recordRemovedState(ctx: FlowCtxOf<'events:unsubscribe'>) {
    removedStates({ subscriptionId: ctx.state.subscriptionId, removed: ctx.state.removed });
  }
}

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

interface RequestOverrides {
  name?: string;
  arguments?: Record<string, unknown>;
  url?: string;
  ctx?: unknown;
}

describe('events:unsubscribe', () => {
  let scope: Scope;

  function subscriptions(): EventSubscriptions {
    return scope.events?.subscriptions as EventSubscriptions;
  }

  function paramsOf({ name = 'order.created', arguments: args, url = CALLBACK }: RequestOverrides) {
    return { name, ...(args && { arguments: args }), delivery: { url } };
  }

  async function subscribe(overrides: RequestOverrides = {}): Promise<string> {
    const params = paramsOf(overrides);
    const request = {
      method: 'events/subscribe' as const,
      params: { ...params, delivery: { url: params.delivery.url, secret: SECRET } },
    };
    const result = await scope.runFlowForOutput('events:subscribe', { request, ctx: overrides.ctx ?? asAda });
    return result.id;
  }

  function unsubscribe(overrides: RequestOverrides = {}) {
    const request = { method: 'events/unsubscribe' as const, params: paramsOf(overrides) };
    return scope.runFlowForOutput('events:unsubscribe', { request, ctx: 'ctx' in overrides ? overrides.ctx : asAda });
  }

  beforeAll(async () => {
    const { instance } = await createTestFetchServer({
      info: { name: 'event-unsubscribe-flow', version: '1.0.0' },
      apps: [ShopApp],
      plugins: [RemovalAuditPlugin],
      auth: { mode: 'local' } as never,
    });
    scope = instance.getScopes()[0] as Scope;
    jest.spyOn(subscriptions().verifier, 'verify').mockResolvedValue({ outcome: 'verified', verifiedAt: Date.now() });
  });

  beforeEach(() => {
    onUnsubscribe.mockClear();
    removals.mockClear();
    removedStates.mockClear();
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it('removes the subscription and tells its event why', async () => {
    const id = await subscribe({ arguments: { status: 'paid' } });

    await expect(unsubscribe({ arguments: { status: 'paid' } })).resolves.toEqual({});

    await expect(subscriptions().store.get(id)).resolves.toBeUndefined();
    expect(onUnsubscribe).toHaveBeenCalledTimes(1);
    expect(onUnsubscribe).toHaveBeenCalledWith(
      { status: 'paid' },
      { id, name: 'order.created', mode: 'webhook', subscriber: expect.objectContaining({ sub: 'ada' }) },
      'unsubscribed',
    );
  });

  it('answers NotFound for a subscription that is already gone, without telling the event twice', async () => {
    await subscribe({ arguments: { status: 'twice' } });
    await unsubscribe({ arguments: { status: 'twice' } });
    onUnsubscribe.mockClear();

    await expect(unsubscribe({ arguments: { status: 'twice' } })).rejects.toMatchObject({
      jsonRpcCode: -32023,
      data: { kind: 'subscription', name: 'order.created' },
    });
    expect(onUnsubscribe).not.toHaveBeenCalled();
  });

  it('answers {} for one that is gone to a caller of the design sketch', async () => {
    const chatgpt = { ...ada, sessionIdPayload: { platformType: 'openai' } };

    await expect(
      unsubscribe({ arguments: { status: 'never-made' }, ctx: { authInfo: chatgpt, surface: 'mcp' } }),
    ).resolves.toEqual({});
  });

  it('finds the subscription whatever the order of the argument keys', async () => {
    const id = await subscribe({ arguments: { status: 'paid', region: 'eu' } });

    await unsubscribe({ arguments: { region: 'eu', status: 'paid' } });

    await expect(subscriptions().store.get(id)).resolves.toBeUndefined();
  });

  it('finds a subscription an earlier version stored under the id of the parsed arguments', async () => {
    const sent = { status: 'paid', unknown: 'dropped' };
    const id = await subscribe({ arguments: sent });
    const { keyedAsSent: _keyed, ...stored } = (await subscriptions().store.get(id)) as EventSubscriptionRecord;
    const earlier = subscriptions().identityOf(stored.principalKey, CALLBACK, 'order.created', { status: 'paid' });
    await subscriptions().store.delete(id);
    await subscriptions().store.upsert({ ...stored, ...earlier });

    await unsubscribe({ arguments: sent });

    await expect(subscriptions().store.get(earlier.id)).resolves.toBeUndefined();
    expect(onUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['of another caller', { arguments: { status: 'kept' }, ctx: asBob }],
    ['to another callback', { arguments: { status: 'kept' }, url: 'https://hooks.example.com/other' }],
    ['with other arguments', { arguments: { status: 'other' } }],
    ['with arguments that only parse to the same', { arguments: { status: 'kept', unknown: 'dropped' } }],
    ['with arguments the event refuses', { arguments: { status: 7 } }],
    ['to an event the server does not have', { name: 'order.refunded', arguments: { status: 'kept' } }],
  ])('leaves a subscription alone for a request %s', async (_label, overrides) => {
    const id = await subscribe({ arguments: { status: 'kept' } });

    await expect(unsubscribe(overrides)).rejects.toMatchObject({ jsonRpcCode: -32023 });

    await expect(subscriptions().store.get(id)).resolves.toBeDefined();
    expect(onUnsubscribe).not.toHaveBeenCalled();
  });

  it.each([
    ['an anonymous caller', { authInfo: { user: { sub: 'anon:1f6c' } }, surface: 'mcp' }, -32024],
    ['a request without context', undefined, -32024],
    [
      'an anonymous caller detected as OpenAI',
      { authInfo: { sessionId: 'anonymous', sessionIdPayload: { platformType: 'openai' } }, surface: 'mcp' },
      -32012,
    ],
  ])('answers %s with Forbidden', async (_label, ctx, jsonRpcCode) => {
    const refusal = unsubscribe({ ctx });

    await expect(refusal).rejects.toThrow(EventForbiddenError);
    await expect(refusal).rejects.toMatchObject({ jsonRpcCode });
  });

  it('runs the hooks of a plugin', async () => {
    await subscribe({ arguments: { status: 'hooked' } });
    await unsubscribe({ arguments: { status: 'hooked' } });

    expect(removals).toHaveBeenCalledWith('order.created');
  });

  it('puts the removed subscription in the state without its signing secrets, for the hooks after removeSubscription', async () => {
    const id = await subscribe({ arguments: { status: 'audited' } });
    const stored = await subscriptions().store.get(id);

    await unsubscribe({ arguments: { status: 'audited' } });

    expect(removedStates).toHaveBeenCalledTimes(1);
    expect(removedStates).toHaveBeenCalledWith({
      subscriptionId: id,
      removed: stored && subscriptionWithoutSecrets(stored),
    });
    expect(JSON.stringify(removedStates.mock.calls[0][0])).not.toContain('whsec_');
  });

  it('names the subscription the request asked for, and nothing removed, when none matched', async () => {
    const id = await subscribe({ arguments: { status: 'audited-twice' } });
    await unsubscribe({ arguments: { status: 'audited-twice' } });
    const chatgpt = { ...ada, sessionIdPayload: { platformType: 'openai' } };
    removedStates.mockClear();

    await unsubscribe({ arguments: { status: 'audited-twice' }, ctx: { authInfo: chatgpt, surface: 'mcp' } });

    expect(removedStates).toHaveBeenCalledWith({ subscriptionId: id, removed: undefined });
  });
});
