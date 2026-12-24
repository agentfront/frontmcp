/**
 * Whose request `onUnsubscribe()` runs in, on Node's AsyncLocalStorage and on the browser async context.
 *
 * An `events/unsubscribe` is asked for by the owner of a subscription, and runs in that request. A poll subscription that
 * lapsed ends as the caller whose poll started it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type TestCallers,
} from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event, Plugin, type FlowCtxOf } from '../../common';
import { EventEndedHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type EventPollLeases } from '../poll/event-poll-leases';

const MINUTE_MS = 60_000;

/** What ran when a subscription ended, in order. */
const calls: Array<Record<string, unknown>> = [];

const feedChanged = event({
  name: 'feed.changed',
  payloadSchema: z.object({ text: z.string() }),
  async onUnsubscribe(_args, { subscriber }, reason) {
    const { caller, client } = await seenRequest(this);
    const region = this.workerEnv?.['REGION'];
    calls.push({ ran: 'onUnsubscribe', reason, owner: subscriber.sub, caller, client, region });
  },
});

@Plugin({ name: 'subscription-ends' })
class SubscriptionEndsPlugin {
  @EventEndedHook.Did('notifyEnded')
  record(ctx: FlowCtxOf<'events:ended'>) {
    calls.push({ ran: 'events:ended', reason: ctx.state.required.reason });
  }
}

@App({
  id: 'feeds',
  name: 'Feeds',
  tools: [SeenRequestTool],
  events: [feedChanged],
  providers: [RequestCounter],
  plugins: [SubscriptionEndsPlugin],
})
class FeedsApp {}

export function describeSubscriptionEndRequests(runtime: string): void {
  describe(`the end of an event subscription (${runtime})`, () => {
    let callers: TestCallers;
    let host: WebhookHost;
    let server: TestFetchServer;

    const pollLeases = () => (server.instance.getScopes()[0] as Scope).events?.pollLeases as EventPollLeases;

    async function ask(method: string, params: Record<string, unknown>) {
      const inRegion: TestFetchServer['handler'] = (request) => server.handler(request, undefined, { REGION: 'eu' });
      const { message } = await rpc20260728(inRegion, method, params, { headers: callers.headersOf('ada') });
      expect(message.error).toBeUndefined();
    }

    /** Moves the clock the server reads; a caller's token is good for ten minutes. */
    function laterBy(ms: number): void {
      const now = Date.now.bind(Date);
      jest.spyOn(Date, 'now').mockImplementation(() => now() + ms);
    }

    beforeAll(async () => {
      callers = await createTestCallers(['ada']);
      host = await startWebhookHost();
    });

    beforeEach(async () => {
      server = await createTestFetchServer({
        info: { name: 'feeds', version: '1.0.0' },
        apps: [FeedsApp],
        auth: callers.auth,
        events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
      });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await disposeServers([server]);
      calls.length = 0;
    });

    afterAll(() => host.close());

    it('runs in the request of the owner who asks for it', async () => {
      const url = host.urlOf('ada');
      const delivery = { mode: 'webhook', url, secret: generateStandardWebhookSecret() };
      await ask('events/subscribe', { name: 'feed.changed', delivery });

      await ask('events/unsubscribe', { name: 'feed.changed', delivery: { url } });

      const owned = { owner: 'ada', caller: 'ada', client: 'ada-app/1.0', region: 'eu' };
      expect(calls).toEqual([
        { ran: 'onUnsubscribe', reason: 'unsubscribed', ...owned },
        { ran: 'events:ended', reason: 'unsubscribed' },
      ]);
    });

    it('is told to the caller whose poll started it again after it lapsed', async () => {
      await ask('events/poll', { name: 'feed.changed', cursor: null });
      laterBy(6 * MINUTE_MS);
      await ask('events/poll', { name: 'feed.changed', cursor: null });
      // In a browser the poll comes before the look for lapsed ones, and renews it
      await waitFor(() => calls.length === (runtime === 'Node' ? 1 : 0), { interval: 5 });
      calls.length = 0;

      await pollLeases().sweep(Date.now() + 6 * MINUTE_MS);

      const owned = { owner: 'ada', caller: 'ada', client: 'ada-app/1.0', region: 'eu' };
      expect(calls).toEqual([{ ran: 'onUnsubscribe', reason: 'expired', ...owned }]);
    });
  });
}
