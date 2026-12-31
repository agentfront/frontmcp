import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import type { NamedEventRequest } from '../event-visibility';
import type EventRegistry from '../event.registry';

const payloadSchema = { id: z.string() };

@App({
  id: 'desk',
  name: 'Desk',
  events: [
    event({ name: 'open.event', payloadSchema }),
    event({ name: 'agent.event', payloadSchema, availableWhen: { surface: ['agent'] } }),
    event({ name: 'owner.event', payloadSchema, authorities: { roles: { any: ['owner'] } } }),
    event({ name: 'polled.event', payloadSchema, delivery: ['poll'] }),
  ],
})
class DeskApp {}

const ada = { user: { sub: 'ada', iss: 'https://auth.example.com' } };
const READS = ['events/poll', 'events/stream', 'events/subscribe'];

describe('the answer to a caller who may not use an event', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'event-visibility', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'local' } as never,
      authorities: { claimsMapping: { roles: 'roles' } },
    });
  });

  afterAll(async () => {
    await server.instance.shutdown();
  });

  /** The answer in place of a request of `method` for the event `name`. */
  function answerOf(method: string, name: string, overrides: Partial<NamedEventRequest> = {}) {
    const events = server.instance.getScopes()[0].events as EventRegistry;
    const ctx = { authInfo: ada as never, surface: 'mcp' };
    return events.answerOfUnusableEvent({ method, name, arguments: {}, ctx, platform: undefined, ...overrides });
  }

  it.each([...READS, 'events/unsubscribe'])('is none for %s of an event the caller may use', async (method) => {
    await expect(answerOf(method, 'open.event')).resolves.toBeUndefined();
  });

  it.each(READS)('is NotFound for %s of an event that is not offered here or not there', async (method) => {
    for (const name of ['agent.event', 'no.event']) {
      await expect(answerOf(method, name)).resolves.toMatchObject({
        refusal: { jsonRpcCode: -32023, data: { kind: 'event', name } },
      });
    }
  });

  it.each(READS)(
    'is Forbidden for %s of an event the authorities refuse, and to an anonymous caller',
    async (method) => {
      await expect(answerOf(method, 'owner.event')).resolves.toMatchObject({ refusal: { jsonRpcCode: -32024 } });
      await expect(answerOf(method, 'open.event', { ctx: { surface: 'mcp' } })).resolves.toMatchObject({
        refusal: { jsonRpcCode: -32024 },
      });
    },
  );

  it('is Unsupported for a delivery mode the event has not', async () => {
    await expect(answerOf('events/subscribe', 'polled.event')).resolves.toMatchObject({
      refusal: { jsonRpcCode: -32026 },
    });
  });

  it.each(['agent.event', 'owner.event', 'no.event', 'polled.event'])(
    'is for a subscribe to %s what its flow answers',
    async (name) => {
      const params = { name, delivery: { url: 'https://hooks.example.com/mcp', secret: 'unread' } };
      const input = {
        request: { method: 'events/subscribe' as const, params },
        ctx: { authInfo: ada, surface: 'mcp' },
      };
      const scope = server.instance.getScopes()[0] as Scope;
      const refused = await scope.runFlowForOutput('events:subscribe', input).catch((error: unknown) => error);
      const { jsonRpcCode, message, data } = refused as Error & { jsonRpcCode: number; data: object };

      const { errorId: _errorId, timestamp: _timestamp, ...details } = data as Record<string, unknown>;
      await expect(answerOf('events/subscribe', name)).resolves.toMatchObject({
        refusal: { jsonRpcCode, message, data: details },
      });
    },
  );

  it.each(['agent.event', 'owner.event', 'no.event'])('leaves an unsubscribe of %s to its flow', async (name) => {
    await expect(answerOf('events/unsubscribe', name)).resolves.toEqual({});
    await expect(answerOf('events/unsubscribe', name, { ctx: { surface: 'mcp' } })).resolves.toEqual({});
  });
});
