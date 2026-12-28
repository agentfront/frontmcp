import { z } from '@frontmcp/lazy-zod';

import { describeConfigIssues } from '../../../errors';
import { EVENT_NAME_MAX_LENGTH, eventsConfigSchema, frontMcpEventMetadataSchema } from '../event.metadata';
import { frontMcpMetadataSchema, parseFrontMcpConfigLite } from '../front-mcp.metadata';

const payloadSchema = { orderId: z.string() };

function parse(metadata: Record<string, unknown>) {
  return frontMcpEventMetadataSchema.safeParse({ name: 'order.created', payloadSchema, ...metadata });
}

function messagesOf(metadata: Record<string, unknown>): string[] {
  return parse(metadata).error?.issues.map((issue) => issue.message) ?? [];
}

describe('event metadata', () => {
  describe('name', () => {
    it.each([
      ['order.created'],
      ['billing/invoice.paid'],
      ['a'],
      ['x'.repeat(EVENT_NAME_MAX_LENGTH)],
      ['commande.créée'],
    ])('accepts %p', (name) => {
      expect(parse({ name }).success).toBe(true);
    });

    it('refuses an empty name', () => {
      expect(messagesOf({ name: '' })).toContain('An event name must not be empty');
    });

    it('refuses a name longer than 128 characters', () => {
      expect(messagesOf({ name: 'x'.repeat(EVENT_NAME_MAX_LENGTH + 1) })).toEqual([
        'An event name must be at most 128 characters',
      ]);
    });

    it.each([['order created'], ['order\tcreated'], ['order.created\n'], ['order\u0000created'], ['order created']])(
      'refuses %p, which has whitespace or a control character',
      (name) => {
        expect(messagesOf({ name })).toEqual(['An event name must not contain whitespace or control characters']);
      },
    );

    it('refuses a missing name', () => {
      expect(frontMcpEventMetadataSchema.safeParse({ payloadSchema }).success).toBe(false);
    });
  });

  describe('schemas', () => {
    it('accepts a raw shape, an empty raw shape and z.object() as payloadSchema', () => {
      expect(
        parse({ payloadSchema: { orderId: z.string(), lines: z.array(z.object({ sku: z.string() })) } }).success,
      ).toBe(true);
      expect(parse({ payloadSchema: {} }).success).toBe(true);
      expect(parse({ payloadSchema: z.object({ orderId: z.string() }) }).success).toBe(true);
    });

    it('requires a payloadSchema', () => {
      expect(frontMcpEventMetadataSchema.safeParse({ name: 'order.created' }).success).toBe(false);
    });

    it.each([
      ['a zod string', z.string()],
      ['a zod array', z.array(z.object({ id: z.string() }))],
      ['a literal', 'string'],
      ['an array', [z.string()]],
      ['a shape with a field that is not a zod schema', { orderId: 'string' }],
      ['null', null],
    ])('refuses %s as payloadSchema', (_label, schema) => {
      expect(messagesOf({ payloadSchema: schema })).toEqual(['Expected a zod raw shape or z.object()']);
    });

    it('takes an optional inputSchema of the same forms', () => {
      expect(parse({}).data?.inputSchema).toBeUndefined();
      expect(parse({ inputSchema: { status: z.string().optional() } }).success).toBe(true);
      expect(parse({ inputSchema: z.object({ status: z.string() }) }).success).toBe(true);
      expect(messagesOf({ inputSchema: z.number() })).toEqual(['Expected a zod raw shape or z.object()']);
    });

    it('keeps the schemas it was given', () => {
      const inputSchema = { status: z.string() };

      const metadata = parse({ inputSchema }).data;

      expect(metadata?.inputSchema).toBe(inputSchema);
      expect(metadata?.payloadSchema).toBe(payloadSchema);
    });
  });

  describe('delivery', () => {
    it('restricts the event to delivery modes', () => {
      expect(parse({ delivery: ['webhook'] }).data?.delivery).toEqual(['webhook']);
      expect(parse({ delivery: ['poll', 'push', 'webhook'] }).success).toBe(true);
      expect(parse({}).data?.delivery).toBeUndefined();
    });

    it('refuses an empty list and an unknown mode', () => {
      expect(messagesOf({ delivery: [] })).toEqual(['delivery must name at least one mode']);
      expect(parse({ delivery: ['email'] }).success).toBe(false);
    });
  });

  describe('priority', () => {
    it("is 'high' or 'normal', and left out unless it is set", () => {
      expect(parse({ priority: 'high' }).data?.priority).toBe('high');
      expect(parse({ priority: 'normal' }).data?.priority).toBe('normal');
      expect(parse({}).data).not.toHaveProperty('priority');
      for (const priority of ['urgent', 'HIGH', '', 1, true, null]) {
        expect(parse({ priority }).error?.issues.map((issue) => issue.path)).toEqual([['priority']]);
      }
    });
  });

  describe('channel', () => {
    const channelProblem = 'channel must be true, or { content?, meta? } with functions of the payload';

    it('is off unless it is set', () => {
      expect(parse({}).data?.channel).toBeUndefined();
    });

    it('takes true, and an object of a content and a meta function', () => {
      const content = (payload: { orderId: string }) => `Order ${payload.orderId}`;
      const meta = (payload: { orderId: string }) => ({ order_id: payload.orderId });

      expect(parse({ channel: true }).data?.channel).toBe(true);
      expect(parse({ channel: {} }).data?.channel).toEqual({});
      expect(parse({ channel: { content } }).data?.channel).toEqual({ content });
      expect(parse({ channel: { content, meta } }).data?.channel).toEqual({ content, meta });
    });

    it('keeps the functions it was given', () => {
      const content = () => 'an order was placed';

      const channel = parse({ channel: { content } }).data?.channel;

      expect(channel).not.toBe(true);
      expect((channel as { content: unknown }).content).toBe(content);
    });

    it.each([
      ['false', false],
      ['a string', 'json'],
      ['content that is not a function', { content: 'an order was placed' }],
      ['meta that is not a function', { meta: { env: 'prod' } }],
    ])('refuses %s', (_label, channel) => {
      expect(messagesOf({ channel })).toEqual([channelProblem]);
    });

    it('refuses a key it does not know', () => {
      expect(messagesOf({ channel: { format: 'json' } })).toEqual(['Unrecognized key: "format"']);
    });
  });

  describe('other fields', () => {
    it('defaults hideFromDiscovery to false', () => {
      expect(parse({}).data?.hideFromDiscovery).toBe(false);
      expect(parse({ hideFromDiscovery: true }).data?.hideFromDiscovery).toBe(true);
    });

    it('accepts a description, tags and availableWhen', () => {
      const metadata = parse({
        description: 'Fires when an order is placed',
        tags: ['orders'],
        availableWhen: { runtime: ['node'] },
      }).data;

      expect(metadata).toMatchObject({
        description: 'Fires when an order is placed',
        tags: ['orders'],
        availableWhen: { runtime: ['node'] },
      });
      expect(parse({ tags: [''] }).success).toBe(false);
    });

    it('accepts ttl bounds in whole positive milliseconds', () => {
      expect(parse({ ttl: { defaultMs: 60_000, maxMs: 3_600_000 } }).success).toBe(true);
      expect(parse({ ttl: { maxMs: 3_600_000 } }).success).toBe(true);
      expect(parse({ ttl: {} }).success).toBe(true);
      expect(parse({ ttl: { defaultMs: 0 } }).success).toBe(false);
      expect(parse({ ttl: { maxMs: 1.5 } }).success).toBe(false);
    });

    it('refuses a default ttl longer than the maximum', () => {
      expect(messagesOf({ ttl: { defaultMs: 120_000, maxMs: 60_000 } })).toEqual([
        'ttl.defaultMs must not exceed ttl.maxMs',
      ]);
    });

    it('keeps fields other packages add, such as authorities', () => {
      expect(parse({ authorities: 'admin' }).data).toMatchObject({ authorities: 'admin' });
    });
  });
});

describe('events configuration', () => {
  const server = { info: { name: 'events-config', version: '1.0.0' }, apps: [] };
  const subscriptions = {
    defaultTtlMs: 3_600_000,
    maxTtlMs: 86_400_000,
    minTtlMs: 60_000,
    allowNoExpiry: false,
    maxPerPrincipal: 100,
    reauthorizeEveryMs: 300_000,
    suspendedTtlMs: 604_800_000,
    setupLeaseMs: 60_000,
  };
  const delivery = {
    timeoutMs: 10_000,
    maxAttempts: 5,
    retryWindowMs: 900_000,
    concurrency: 16,
  };
  const webhook = {
    enabled: true,
    allowedCallbacks: [],
    unsafeAllowLocalCallbacks: false,
    verification: { cacheTtlMs: 3_600_000, timeoutMs: 10_000, maxAttemptsPerHost: 10 },
    delivery,
    rotationGraceMs: 300_000,
  };
  const publishEndpoint = { enabled: false, path: '/events/publish' };
  const buffer = { maxAgeMs: 600_000, maxEvents: 10_000 };
  const poll = { enabled: true, nextPollMs: 30_000, maxEvents: 100 };
  const push = { enabled: true, heartbeatMs: 25_000 };
  const defaults = { compat: 'auto', subscriptions, webhook, publishEndpoint, buffer, poll, push, bridge: true };

  it('defaults compat to auto, and the subscription and webhook settings', () => {
    expect(eventsConfigSchema.parse({})).toEqual(defaults);
    expect(eventsConfigSchema.parse({ enabled: false, compat: 'sketch' })).toEqual({
      ...defaults,
      enabled: false,
      compat: 'sketch',
    });
    expect(eventsConfigSchema.parse({ compat: 'sep-3415' }).compat).toBe('sep-3415');
  });

  it('refuses an unknown compat and a non-boolean enabled', () => {
    expect(eventsConfigSchema.safeParse({ compat: 'chatgpt' }).success).toBe(false);
    expect(eventsConfigSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
  });

  it('is part of the @FrontMcp configuration', () => {
    expect(frontMcpMetadataSchema.parse({ ...server, events: { enabled: true } }).events).toEqual({
      ...defaults,
      enabled: true,
    });
    expect(frontMcpMetadataSchema.parse(server).events).toBeUndefined();
    expect(frontMcpMetadataSchema.safeParse({ ...server, events: { compat: 'legacy' } }).success).toBe(false);
  });

  it('is kept by the CLI configuration parser', () => {
    expect(parseFrontMcpConfigLite({ ...server, events: { compat: 'sketch' } }).events).toEqual({
      ...defaults,
      compat: 'sketch',
    });
    expect(() => parseFrontMcpConfigLite({ ...server, events: { compat: 'legacy' } } as never)).toThrow();
  });

  it.each([
    ['events', { subscriptons: { maxPerPrincipal: 3 } }, 'events: Unrecognized key: "subscriptons"'],
    [
      'events.subscriptions',
      { subscriptions: { maxPerPrincpal: 3 } },
      'events.subscriptions: Unrecognized key: "maxPerPrincpal"',
    ],
    ['events.webhook', { webhook: { enable: false } }, 'events.webhook: Unrecognized key: "enable"'],
    [
      'events.webhook.verification',
      { webhook: { verification: { timeout: 5_000 } } },
      'events.webhook.verification: Unrecognized key: "timeout"',
    ],
    [
      'events.webhook.delivery',
      { webhook: { delivery: { attempts: 3 } } },
      'events.webhook.delivery: Unrecognized key: "attempts"',
    ],
    [
      'events.publishEndpoint',
      { publishEndpoint: { enable: true } },
      'events.publishEndpoint: Unrecognized key: "enable"',
    ],
    ['events.buffer', { buffer: { maxAge: 60_000 } }, 'events.buffer: Unrecognized key: "maxAge"'],
    ['events.poll', { poll: { nextPoll: 5_000 } }, 'events.poll: Unrecognized key: "nextPoll"'],
    ['events.push', { push: { heartbeat: 5_000 } }, 'events.push: Unrecognized key: "heartbeat"'],
  ])('refuses a key %s does not know, with where it is and its name', (_level, events, issue) => {
    const refused = frontMcpMetadataSchema.safeParse({ ...server, events });

    expect(describeConfigIssues(refused.error)).toBe(issue);
    expect(() => parseFrontMcpConfigLite({ ...server, events } as never)).toThrow('Unrecognized key');
  });

  it('gives the same settings when its own output is parsed again', () => {
    const parsed = eventsConfigSchema.parse({ subscriptions: { maxPerPrincipal: 5 }, webhook: { enabled: false } });

    expect(eventsConfigSchema.parse(parsed)).toEqual(parsed);
  });

  describe('subscriptions', () => {
    it('keeps the lifetimes and limits a server sets', () => {
      const parsed = eventsConfigSchema.parse({
        subscriptions: {
          defaultTtlMs: 600_000,
          maxTtlMs: 1_200_000,
          minTtlMs: 30_000,
          maxPerPrincipal: 5,
          reauthorizeEveryMs: 60_000,
          suspendedTtlMs: 86_400_000,
          setupLeaseMs: 5_000,
        },
      });

      expect(parsed.subscriptions).toEqual({
        defaultTtlMs: 600_000,
        maxTtlMs: 1_200_000,
        minTtlMs: 30_000,
        allowNoExpiry: false,
        maxPerPrincipal: 5,
        reauthorizeEveryMs: 60_000,
        suspendedTtlMs: 86_400_000,
        setupLeaseMs: 5_000,
      });
    });

    it.each([
      ['a default above the maximum', { defaultTtlMs: 7_200_000, maxTtlMs: 3_600_000 }],
      ['a maximum below the built-in default', { maxTtlMs: 600_000 }],
      ['a minimum above the default', { minTtlMs: 7_200_000 }],
    ])('refuses %s, naming the three lifetimes', (_label, lifetimes) => {
      const result = eventsConfigSchema.safeParse({ subscriptions: lifetimes });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe(
        'events.subscriptions needs minTtlMs <= defaultTtlMs <= maxTtlMs; set the three together',
      );
    });

    it.each([
      ['a zero lifetime', { defaultTtlMs: 0 }],
      ['a fractional lifetime', { maxTtlMs: 1000.5 }],
      ['a limit of no subscriptions', { maxPerPrincipal: 0 }],
    ])('refuses %s', (_label, value) => {
      expect(eventsConfigSchema.safeParse({ subscriptions: value }).success).toBe(false);
    });

    it('allows subscriptions without expiry only with a store that outlives the process', () => {
      const allowNoExpiry = { subscriptions: { allowNoExpiry: true } };
      const refused = eventsConfigSchema.safeParse(allowNoExpiry);

      expect(refused.success).toBe(false);
      expect(refused.error?.issues[0].message).toBe(
        'events.subscriptions.allowNoExpiry needs events.store.redis or events.store.sqlite, or on Cloudflare Workers ' +
          "events.store.type: 'cloudflare-d1' or 'cloudflare-durable-object'",
      );
      expect(
        eventsConfigSchema.safeParse({ ...allowNoExpiry, store: { sqlite: { path: 'events.sqlite' } } }).success,
      ).toBe(true);
      expect(eventsConfigSchema.safeParse({ ...allowNoExpiry, store: { redis: { host: 'localhost' } } }).success).toBe(
        true,
      );
      for (const type of ['cloudflare-d1', 'cloudflare-durable-object']) {
        expect(eventsConfigSchema.safeParse({ ...allowNoExpiry, store: { type } }).success).toBe(true);
      }
      expect(eventsConfigSchema.safeParse({ ...allowNoExpiry, store: { keyPrefix: 'app:' } }).success).toBe(false);
    });
  });

  describe('buffer and poll', () => {
    it('keeps what a server sets, and defaults the rest', () => {
      const parsed = eventsConfigSchema.parse({
        buffer: { maxEvents: 500 },
        poll: { enabled: false, nextPollMs: 5000 },
      });

      expect(parsed.buffer).toEqual({ maxAgeMs: 600_000, maxEvents: 500 });
      expect(parsed.poll).toEqual({ enabled: false, nextPollMs: 5000, maxEvents: 100 });
    });

    it('keeps the push settings a server sets, and refuses a heartbeat that is not a positive integer', () => {
      expect(eventsConfigSchema.parse({ push: { heartbeatMs: 5000 } }).push).toEqual({
        enabled: true,
        heartbeatMs: 5000,
      });
      expect(eventsConfigSchema.parse({ push: { enabled: false } }).push).toEqual({
        enabled: false,
        heartbeatMs: 25_000,
      });
      expect(eventsConfigSchema.safeParse({ push: { heartbeatMs: 0 } }).success).toBe(false);
    });

    it('refuses sizes and intervals that are not positive integers', () => {
      expect(eventsConfigSchema.safeParse({ buffer: { maxAgeMs: 0 } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ buffer: { maxEvents: 1.5 } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ poll: { nextPollMs: -1 } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ poll: { maxEvents: 0 } }).success).toBe(false);
    });
  });

  describe('store', () => {
    it('takes a SQLite file with a path, or Redis, and a key prefix', () => {
      const parsed = eventsConfigSchema.parse({
        store: { sqlite: { path: 'events.sqlite' }, keyPrefix: 'app:events:' },
      });

      expect(parsed.store).toMatchObject({ sqlite: { path: 'events.sqlite' }, keyPrefix: 'app:events:' });
    });

    it('refuses SQLite without a path, an empty key prefix, and both backends at once', () => {
      expect(eventsConfigSchema.safeParse({ store: { sqlite: {} } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ store: { keyPrefix: '' } }).success).toBe(false);

      const both = eventsConfigSchema.safeParse({
        store: { sqlite: { path: 'events.sqlite' }, redis: { host: 'localhost' } },
      });
      expect(both.success).toBe(false);
      expect(both.error?.issues[0].message).toBe('events.store takes redis or sqlite, not both');
    });

    it.each([
      { type: 'cloudflare-d1' },
      { type: 'cloudflare-d1', cloudflareD1: { binding: 'EVENTS_DB', table: 'events' }, keyPrefix: 'shop:' },
      { type: 'cloudflare-durable-object' },
      { type: 'cloudflare-durable-object', cloudflareDurableObject: { binding: 'EVENTS_STORE', name: 'events' } },
    ])('takes a store of a Cloudflare Worker: %j', (store) => {
      const parsed = eventsConfigSchema.parse({ store });

      expect(parsed.store).toEqual(store);
      expect(eventsConfigSchema.parse(parsed)).toEqual(parsed);
    });

    it('refuses Cloudflare KV, two stores at once, and a key it does not know, naming the option', () => {
      const problemOf = (store: object) =>
        describeConfigIssues(frontMcpMetadataSchema.safeParse({ ...server, events: { store } }).error);

      expect(problemOf({ type: 'cloudflare-kv' })).toContain('Cloudflare KV has no compare-and-set');
      expect(problemOf({ type: 'cloudflare-d1', redis: { host: 'localhost' } })).toBe(
        "events.store: events.store.type is 'cloudflare-d1', so events.store takes no redis",
      );
      expect(problemOf({ keyPrefx: 'shop:' })).toContain(
        'events.store has no key "keyPrefx". Its keys are type, redis,',
      );
      expect(problemOf({ keyPrefix: '' })).toBe('events.store.keyPrefix: events.store.keyPrefix must not be empty');
    });
  });

  describe('webhook', () => {
    it('keeps what a server sets, and defaults the rest', () => {
      const parsed = eventsConfigSchema.parse({
        webhook: {
          enabled: false,
          allowedCallbacks: ['https://hooks.example.com/mcp/'],
          unsafeAllowLocalCallbacks: true,
          verification: { timeoutMs: 2000, maxAttemptsPerHost: 50 },
          rotationGraceMs: 60_000,
        },
      });

      expect(parsed.webhook).toEqual({
        enabled: false,
        allowedCallbacks: ['https://hooks.example.com/mcp/'],
        unsafeAllowLocalCallbacks: true,
        verification: { cacheTtlMs: 3_600_000, timeoutMs: 2000, maxAttemptsPerHost: 50 },
        delivery,
        rotationGraceMs: 60_000,
      });
    });

    it('keeps the delivery settings a server sets', () => {
      const parsed = eventsConfigSchema.parse({
        webhook: { delivery: { timeoutMs: 2000, maxAttempts: 3, backoffMs: 500, concurrency: 4 } },
      });

      expect(parsed.webhook.delivery).toEqual({
        timeoutMs: 2000,
        maxAttempts: 3,
        retryWindowMs: 900_000,
        backoffMs: 500,
        concurrency: 4,
      });
    });

    it('refuses a first wait longer than the longest wait, and no attempt at all', () => {
      const backwards = eventsConfigSchema.safeParse({
        webhook: { delivery: { backoffMs: 5000, maxBackoffMs: 1000 } },
      });

      expect(backwards.success).toBe(false);
      expect(backwards.error?.issues[0].message).toBe('events.webhook.delivery needs backoffMs <= maxBackoffMs');
      expect(eventsConfigSchema.safeParse({ webhook: { delivery: { maxAttempts: 0 } } }).success).toBe(false);
    });

    it('takes a longest wait alone, however short, and refuses a first wait over a minute without one', () => {
      const accepts = (delivery: object) => eventsConfigSchema.safeParse({ webhook: { delivery } }).success;

      expect(accepts({ maxBackoffMs: 1000 })).toBe(true);
      expect(accepts({ backoffMs: 60_000 })).toBe(true);
      expect(accepts({ backoffMs: 60_001 })).toBe(false);
      expect(accepts({ backoffMs: 60_001, maxBackoffMs: 120_000 })).toBe(true);
    });

    it.each([
      [{ concurrencyPerSubscriber: 2, reservedForHighPriority: 1 }],
      [{ reservedForHighPriority: 3 }],
      [{ concurrency: 1, reservedForHighPriority: 0 }],
    ])('takes the slots reserved for high priority in %p', (slots) => {
      const parsed = eventsConfigSchema.parse({ webhook: { delivery: slots } });

      expect(parsed.webhook.delivery).toMatchObject(slots);
    });

    it.each([
      ['concurrencyPerSubscriber', { concurrencyPerSubscriber: 2, reservedForHighPriority: 2 }],
      ['the default share, a quarter of concurrency', { reservedForHighPriority: 4 }],
      [
        'concurrency, when it is the smaller',
        { concurrency: 2, concurrencyPerSubscriber: 8, reservedForHighPriority: 2 },
      ],
    ])('refuses to reserve every slot of %s', (_limit, slots) => {
      const refused = eventsConfigSchema.safeParse({ webhook: { delivery: slots } });

      expect(refused.error?.issues.map((issue) => issue.message)).toEqual([
        expect.stringMatching(/^events\.webhook\.delivery\.reservedForHighPriority must be less than the slots of one/),
      ]);
    });

    it.each([[-1], [0.5], ['1']])('refuses %p slots reserved for high priority', (reservedForHighPriority) => {
      const refused = eventsConfigSchema.safeParse({ webhook: { delivery: { reservedForHighPriority } } });

      expect(refused.error?.issues.map((issue) => issue.path)).toEqual([
        ['webhook', 'delivery', 'reservedForHighPriority'],
      ]);
    });

    it('refuses an allowed callback that is not a URL, and durations that are not positive', () => {
      expect(eventsConfigSchema.safeParse({ webhook: { allowedCallbacks: ['/hooks/'] } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ webhook: { rotationGraceMs: 0 } }).success).toBe(false);
      expect(eventsConfigSchema.safeParse({ webhook: { verification: { cacheTtlMs: -1 } } }).success).toBe(false);
      for (const maxAttemptsPerHost of [0, 2.5]) {
        expect(eventsConfigSchema.safeParse({ webhook: { verification: { maxAttemptsPerHost } } }).success).toBe(false);
      }
    });
  });
});
