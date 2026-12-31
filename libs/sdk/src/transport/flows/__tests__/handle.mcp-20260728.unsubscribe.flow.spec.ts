/** An `events/unsubscribe` whose argument header is wrong, for an event the caller can no longer subscribe to. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestCallers, type TestCallers } from '../../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event } from '../../../common';
import type EventRegistry from '../../../event/event.registry';
import { type EventSubscriptions } from '../../../event/subscription/event-subscriptions';

const HEADER_MISMATCH = -32020;
const NOT_FOUND = -32023;
const inputSchema = { region: z.string().meta({ 'x-mcp-header': 'Region' }) };
const payloadSchema = { id: z.string() };
const delivery = { mode: 'webhook', url: 'https://hooks.example.com/mcp' };

@App({
  id: 'desk',
  name: 'Desk',
  events: [
    event({ name: 'report.ready', inputSchema, payloadSchema }),
    event({ name: 'report.withdrawn', inputSchema, payloadSchema }),
  ],
})
class DeskApp {}

describe('events/unsubscribe with a wrong argument header', () => {
  let server: TestFetchServer;
  let callers: TestCallers;

  const events = () => server.instance.getScopes()[0].events as EventRegistry;
  const subscriptions = () => events().subscriptions as EventSubscriptions;

  beforeAll(async () => {
    callers = await createTestCallers(['ada', 'sam']);
    server = await createTestFetchServer({
      info: { name: 'unsubscribe-headers', version: '1.0.0' },
      apps: [DeskApp],
      auth: callers.auth,
    });
    jest.spyOn(subscriptions().verifier, 'verify').mockResolvedValue({ outcome: 'verified', verifiedAt: Date.now() });
  });

  afterAll(async () => {
    await server.instance.shutdown();
    jest.restoreAllMocks();
  });

  async function send(method: string, name: string, caller: 'ada' | 'sam', region: string, extra: object = {}) {
    const params = { name, arguments: { region: 'eu' }, delivery: { ...delivery, ...extra } };
    const headers = { ...callers.headersOf(caller), 'mcp-param-region': region };
    return (await rpc20260728(server.handler, method, params, { headers })).message;
  }

  async function subscribe(name: string): Promise<string> {
    const { result } = await send('events/subscribe', name, 'ada', 'eu', { secret: generateStandardWebhookSecret() });
    return result?.['id'] as string;
  }

  it('ends the subscription of its caller, and of nobody else, when the event is not offered to them now', async () => {
    const id = await subscribe('report.withdrawn');
    events().withholdWebhookFrom('report.withdrawn');

    const byAnother = await send('events/unsubscribe', 'report.withdrawn', 'sam', 'us');
    expect(byAnother.error?.code).toBe(NOT_FOUND);
    await expect(subscriptions().store.get(id)).resolves.toBeDefined();

    const byOwner = await send('events/unsubscribe', 'report.withdrawn', 'ada', 'us');
    expect(byOwner.error).toBeUndefined();
    await expect(subscriptions().store.get(id)).resolves.toBeUndefined();
  });

  it('is refused for the header when the caller may use the event', async () => {
    const id = await subscribe('report.ready');

    expect((await send('events/unsubscribe', 'report.ready', 'ada', 'us')).error?.code).toBe(HEADER_MISMATCH);
    await expect(subscriptions().store.get(id)).resolves.toBeDefined();
  });
});
