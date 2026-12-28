/**
 * The default of `events.webhook.delivery.concurrency` by runtime, and why a Cloudflare Worker has one of its own: the
 * platform sends six requests of a request at a time and queues the others, while the timeout of these already runs.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  generateStandardWebhookSecret,
  getRuntimeContext,
  sendOutboundRequest,
  type OutboundRequest,
  type OutboundResult,
} from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type FrontMcpConfigInput } from '../../common';
import { eventsConfigSchema } from '../../common/metadata/event.metadata';
import { type Scope } from '../../scope/scope.instance';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return {
    ...actual,
    getRuntimeContext: jest.fn(actual.getRuntimeContext),
    isEdgeRuntime: jest.fn(() => true),
    sendOutboundRequest: jest.fn(),
  };
});

const PLATFORM_CONNECTIONS = 6;
const TIMEOUT_MS = 100;

const on = (runtime: string, provider: string) =>
  jest.mocked(getRuntimeContext).mockReturnValue({ runtime, provider, deployment: 'serverless' } as never);

/** Sends as Cloudflare does: six at a time wait for their answer, and the timeout of a further one runs in the queue. */
function platformThatAnswers(answer: (index: number) => Promise<OutboundResult>) {
  let sent = 0;
  let waiting = 0;
  const queue: Array<() => void> = [];
  return async ({ timeoutMs }: OutboundRequest): Promise<OutboundResult> => {
    const timedOut = new Promise<OutboundResult>((resolve) =>
      setTimeout(() => resolve({ answered: false, reason: 'timeout' }), timeoutMs),
    );
    const exchange = async () => {
      if (waiting === PLATFORM_CONNECTIONS) await new Promise<void>((start) => queue.push(start));
      waiting += 1;
      const answered = await Promise.race([answer(sent++), timedOut]);
      waiting -= 1;
      queue.shift()?.();
      return answered;
    };
    return Promise.race([exchange(), timedOut]);
  };
}

const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

describe('events.webhook.delivery.concurrency', () => {
  const concurrencyWith = (delivery = {}) => eventsConfigSchema.parse({ webhook: { delivery } }).webhook.delivery;

  it.each([
    ['a Cloudflare Worker', 'edge', 'cloudflare', 6],
    ['Node', 'node', 'bare', 16],
    ['a build on Cloudflare Pages, which runs Node', 'node', 'cloudflare', 16],
    ['another edge runtime', 'edge', 'vercel', 16],
    ['a browser', 'browser', 'bare', 16],
  ])('has a default for %s', (_label, runtime, provider, expected) => {
    on(runtime, provider);

    expect(concurrencyWith().concurrency).toBe(expected);
  });

  it.each([2, 12])('stays %i on a Cloudflare Worker when the server sets it', (concurrency) => {
    on('edge', 'cloudflare');

    expect(concurrencyWith({ concurrency }).concurrency).toBe(concurrency);
  });

  it('lets the seventh of seven receivers get the event on a Worker, though six hang', async () => {
    on('edge', 'cloudflare');
    const delivered: OutboundResult = { answered: true, status: 200, body: '', bodyTruncated: false, headers: {} };
    jest
      .mocked(sendOutboundRequest)
      .mockImplementation(
        platformThatAnswers(
          (index) => new Promise((resolve) => index === 6 && setTimeout(() => resolve(delivered), 20)),
        ),
      );
    const { instance } = await createTestFetchServer({
      info: { name: 'connections', version: '1.0.0' },
      apps: [ShopApp],
      auth: { mode: 'local' },
      events: { webhook: { allowedCallbacks: ['https://hooks.example.com/'], delivery: { timeoutMs: TIMEOUT_MS } } },
    } as FrontMcpConfigInput);
    const scope = instance.getScopes()[0] as Scope;
    for (let index = 0; index < 7; index++) {
      const user = { sub: `user_${index}`, iss: 'https://auth.example.com' };
      const delivery = { url: `https://hooks.example.com/${index}`, secret: generateStandardWebhookSecret() };
      await scope.runFlowForOutput('events:subscribe', {
        request: { method: 'events/subscribe', params: { name: 'order.created', arguments: {}, delivery } },
        ctx: { authInfo: { sessionId: `session_${index}`, user }, surface: 'mcp' },
      } as never);
    }

    await scope.events?.publisher?.publish(orderCreated, { orderId: 'o-1' });

    expect(sendOutboundRequest).toHaveBeenCalledTimes(7);
    await expect(scope.events?.outbox?.depth()).resolves.toBe(6);
    await instance.shutdown();
  });
});
