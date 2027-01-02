import type { AuthoritiesMetadata } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { EVENT_DELIVERY_MODES, type EventDeliveryMode } from '@frontmcp/protocol';
import { entryAvailabilitySchema, type EntryAvailability } from '@frontmcp/utils';

import { type RawZodShape } from '../types';
import { type RedisOptionsInput } from '../types/options/redis';
import { type SqliteOptionsInput } from '../types/options/sqlite';
import { LONGEST_BUFFER_CURSOR_LENGTH } from '../utils/event-buffer-cursor.utils';
import { defaultDeliveryConcurrency, deliverySlotsPerSubscriber } from '../utils/event-delivery-slots.utils';
import { DEFAULT_MAX_BACKOFF_MS } from '../utils/event-delivery-waits.utils';
import { sharedStoreSchema, type CloudflareStoreOptions } from './shared-store.metadata';

declare global {
  /** Declarative metadata extends for the Event decorator. */
  interface ExtendFrontMcpEventMetadata {}
}

/** A zod raw shape or `z.object()`: subscription arguments and event payloads are objects. */
export type EventSchemaType = z.ZodRawShape | z.ZodObject;

export const EVENT_NAME_MAX_LENGTH = 128;

/** What a webhook delivery's priority may be. */
export const EVENT_PRIORITIES = ['high', 'normal'] as const;

export type EventPriority = (typeof EVENT_PRIORITIES)[number];

/** The object a schema given as a raw shape or as a `z.object()` describes. */
export type EventSchemaOutput<Schema> = Schema extends z.ZodObject
  ? z.output<Schema>
  : Schema extends z.ZodRawShape
    ? z.output<z.ZodObject<Schema>>
    : never;

/** How an occurrence is told to Claude Code sessions as a `<channel>` tag. */
export interface EventChannelOptions<Payload = Record<string, unknown>> {
  /** The text of the tag. @default the payload as JSON */
  content?: (payload: Payload) => string;
  /** Attributes of the tag, beside `event` and `event_id`. A character that is not a letter, digit or `_` becomes `_`. */
  meta?: (payload: Payload) => Record<string, string>;
}

export interface EventTtlOptions {
  /** Lifetime granted to a subscription that suggests none. */
  defaultMs?: number;
  /** Longest lifetime granted to a subscription. */
  maxMs?: number;
}

/** Declarative metadata describing an event type clients can subscribe to. */
export interface EventMetadata<
  InSchema extends EventSchemaType = EventSchemaType,
  PayloadSchema extends EventSchemaType = EventSchemaType,
> extends ExtendFrontMcpEventMetadata {
  /** Unique in the server; at most 128 characters, without whitespace or control characters. */
  name: string;

  /** The name `events/list` gives for display. */
  title?: string;

  /** What the event is and when it fires. @default the title, or else the name */
  description?: string;

  /** The arguments of a subscription. Without it, a subscription takes none. */
  inputSchema?: InSchema;

  /** The `data` of each occurrence. */
  payloadSchema: PayloadSchema;

  /** Restricts the delivery modes of this event. By default it offers every mode the server can perform. */
  delivery?: EventDeliveryMode[];

  tags?: string[];

  /** Leaves the event out of `events/list`; a client that knows its name can still subscribe. */
  hideFromDiscovery?: boolean;

  availableWhen?: EntryAvailability;

  /** Subscription lifetime bounds for this event, within the server's. */
  ttl?: EventTtlOptions;

  /**
   * `'high'` starts this event's webhook deliveries before the normal ones of the same subscriber that wait for a slot.
   * @default 'normal'
   */
  priority?: EventPriority;

  /**
   * Also send each published occurrence to the connected Claude Code sessions, as a channel notification. `true`
   * sends the payload as JSON. It is not a delivery mode: `events/list` does not show it.
   */
  channel?: true | EventChannelOptions<EventSchemaOutput<PayloadSchema>>;
}

const eventNameSchema = z
  .string()
  .min(1, 'An event name must not be empty')
  .max(EVENT_NAME_MAX_LENGTH, `An event name must be at most ${EVENT_NAME_MAX_LENGTH} characters`)
  .regex(/^[^\s\p{Cc}]+$/u, 'An event name must not contain whitespace or control characters');

/** Whether a schema was given as a `z.object()`. */
function isZodObject(value: unknown): boolean {
  const schema = value as { type?: unknown; safeParse?: unknown } | null;
  return typeof schema?.safeParse === 'function' && schema.type === 'object';
}

/** Whether a schema was given as a raw shape of zod fields. */
function isZodRawShape(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (field) => typeof (field as { safeParse?: unknown } | null)?.safeParse === 'function',
  );
}

const eventSchemaTypeSchema = z.custom<EventSchemaType>((value) => isZodObject(value) || isZodRawShape(value), {
  message: 'Expected a zod raw shape or z.object()',
});

const eventTtlSchema = z
  .object({
    defaultMs: z.number().int().positive().optional(),
    maxMs: z.number().int().positive().optional(),
  })
  .refine((ttl) => ttl.defaultMs === undefined || ttl.maxMs === undefined || ttl.defaultMs <= ttl.maxMs, {
    message: 'ttl.defaultMs must not exceed ttl.maxMs',
  });

/** A `channel` function, kept as it is: `z.function()` would wrap it. */
const channelFunctionSchema = z.custom<(payload: never) => unknown>((value) => typeof value === 'function');

const eventChannelSchema = z.union(
  [
    z.literal(true),
    z.strictObject({
      content: channelFunctionSchema.optional(),
      meta: channelFunctionSchema.optional(),
    } satisfies RawZodShape<EventChannelOptions>),
  ],
  { error: 'channel must be true, or { content?, meta? } with functions of the payload' },
);

export const frontMcpEventMetadataSchema = z
  .object({
    name: eventNameSchema,
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: eventSchemaTypeSchema.optional(),
    payloadSchema: eventSchemaTypeSchema,
    delivery: z.array(z.enum(EVENT_DELIVERY_MODES)).min(1, 'delivery must name at least one mode').optional(),
    tags: z.array(z.string().min(1)).optional(),
    hideFromDiscovery: z.boolean().optional().default(false),
    availableWhen: entryAvailabilitySchema.optional(),
    ttl: eventTtlSchema.optional(),
    priority: z.enum(EVENT_PRIORITIES).optional(),
    channel: eventChannelSchema.optional(),
  } satisfies RawZodShape<EventMetadata, ExtendFrontMcpEventMetadata>)
  .passthrough();

/** Which dialect of the events protocol a caller is answered in. */
export type EventsCompat = 'auto' | 'sep-3415' | 'sketch';

/**
 * Where subscriptions are kept: Redis, a SQLite file, or on Cloudflare Workers a D1 database or a Durable Object, which
 * every isolate shares (`{ type: 'cloudflare-d1' }`, `{ type: 'cloudflare-durable-object' }`). Without one they live in
 * memory and end with the process.
 */
export interface EventsStoreOptions extends CloudflareStoreOptions {
  redis?: RedisOptionsInput;
  sqlite?: SqliteOptionsInput & { path: string };
  /**
   * The prefix of every key the store writes. An app with an endpoint of its own (`splitByApp`, `standalone`) adds a
   * prefix of its own to it, so its events and subscriptions are its own.
   * @default 'mcp:events:<hash of the server name>:'
   */
  keyPrefix?: string;
}

export interface EventSubscriptionsOptions {
  /** The lifetime of a subscription that asks for none. @default 3_600_000 (1 hour) */
  defaultTtlMs?: number;
  /** The longest lifetime granted. @default 86_400_000 (24 hours) */
  maxTtlMs?: number;
  /** The shortest lifetime granted, whatever a subscription asks for. @default 60_000 (1 minute) */
  minTtlMs?: number;
  /** Grant `ttlMs: null`, a subscription that never expires. Needs `events.store`. @default false */
  allowNoExpiry?: boolean;
  /** How many webhook subscriptions, poll leases and open streams one caller may hold, each kind apart. @default 100 */
  maxPerPrincipal?: number;
  /**
   * How many bytes the callback URLs, arguments and cursors of one caller's webhook subscriptions may take together.
   * @default 1_048_576 (1 MiB)
   */
  maxBytesPerPrincipal?: number;
  /** The longest cursor a subscribe, a poll or a stream may name, in characters: at least 49. @default 4096 */
  maxCursorLength?: number;
  /** How often a publish checks a subscription's owner against the event's `authorities` again. @default 300_000 */
  reauthorizeEveryMs?: number;
  /**
   * How long a suspended subscription without expiry is kept, with its deliveries, before it is ended.
   * @default 604_800_000 (7 days)
   */
  suspendedTtlMs?: number;
  /** Longer than the slowest `onSubscribe`: past it, a subscribe sets an unready one up anew. @default 60_000 */
  setupLeaseMs?: number;
}

export interface EventsWebhookVerificationOptions {
  /** How long a callback a caller proved stays verified for that caller. @default 3_600_000 (1 hour) */
  cacheTtlMs?: number;
  /** How long the callback has to answer the verification request. @default 10_000 */
  timeoutMs?: number;
  /** Verification attempts per callback host and minute, whatever its port; each sends up to two requests. @default 10 */
  maxAttemptsPerHost?: number;
}

export interface EventsWebhookDeliveryOptions {
  /**
   * How long a callback has to answer one delivery, and the event's `authorities` and `authorize()` to answer before a
   * retry. @default 10_000
   */
  timeoutMs?: number;
  /** How many times one delivery is attempted. @default 5 */
  maxAttempts?: number;
  /**
   * How long after its first attempt a delivery is still retried; a wait for its WAG owner to be checked, or for the
   * refresh of its suspended subscription, does not count.
   * @default 900_000 (15 minutes)
   */
  retryWindowMs?: number;
  /**
   * The wait before the second attempt; it doubles with each attempt. Unset, the waits are 5 s, 20 s, 80 s and 5
   * minutes, so an outage of a few minutes loses no event.
   */
  backoffMs?: number;
  /** The longest wait between two attempts. @default 60_000 with `backoffMs`, else 300_000 */
  maxBackoffMs?: number;
  /**
   * How many deliveries are in flight at once in one process, or in one request of an edge runtime.
   * @default 16, on a Cloudflare Worker 6
   */
  concurrency?: number;
  /**
   * How many of them may go to the subscriptions of one owner at once, so a subscriber whose callbacks are slow does not
   * hold back the deliveries of the others. The subscriptions whose callbacks keep failing do not count here: all of
   * them, whoever owns them, share as many together, at most a quarter of `concurrency` and at least 1.
   * @default a quarter of `concurrency`, at least 1
   */
  concurrencyPerSubscriber?: number;
  /**
   * How many of a subscriber's slots only its high-priority deliveries take, so slow normal ones never hold them all.
   * Fewer than the slots it has. @default 0
   */
  reservedForHighPriority?: number;
}

export interface EventsWebhookOptions {
  /** `false` turns webhook delivery off. @default true */
  enabled?: boolean;
  /** Callback URL prefixes accepted without a verification request, such as `https://hooks.example.com/mcp/`. */
  allowedCallbacks?: string[];
  /** Test-only: also accept `http:` callbacks and loopback or private addresses. @default false */
  unsafeAllowLocalCallbacks?: boolean;
  verification?: EventsWebhookVerificationOptions;
  delivery?: EventsWebhookDeliveryOptions;
  /** How long deliveries stay signed with the secret a refresh replaced. @default 300_000 (5 minutes) */
  rotationGraceMs?: number;
}

/** The shortest `events.publishEndpoint.secret` accepted. */
const EVENT_PUBLISH_SECRET_MIN_LENGTH = 32;

/** The HTTP endpoint another service publishes events on, one event per `POST`. */
export interface EventsPublishEndpointOptions {
  /** Serve the endpoint. @default false */
  enabled?: boolean;
  /** Where it is served, under the scope's route base. @default '/events/publish' */
  path?: string;
  /**
   * The shared secret callers sign each request with, as the callers of a workflow webhook do; at least 32
   * characters. Each signed request publishes at most once among the instances that share the server's store (`redis`,
   * `sqlite`, `events.store`, `idempotency.store`). Without a secret, a caller presents the bearer credentials of the
   * MCP endpoint.
   */
  secret?: string;
  /**
   * The rule a bearer caller must satisfy, with the request body as its input. Not taken together with `secret`.
   * Without `secret`, it is required: the endpoint does not start with neither.
   */
  authorities?: AuthoritiesMetadata;
  /**
   * The rule a bearer caller must satisfy to publish outside its own tenant, with the request body as its input.
   * Without it, a caller with a tenant publishes only to that tenant: an `audience.tenantId` naming another one is
   * refused (403), and a publish without one goes to the caller's tenant alone.
   */
  crossTenant?: AuthoritiesMetadata;
}

/** The recent occurrences of each event `events/poll` and `events/stream` read, in the memory of the publishing process. */
export interface EventsBufferOptions {
  /** How long a published occurrence can still be polled. @default 600_000 (10 minutes) */
  maxAgeMs?: number;
  /**
   * How many occurrences are kept for one event, of all tenants together. Past it, the oldest one goes of the publisher
   * and tenant that have the most there. @default 10_000
   */
  maxEvents?: number;
}

export interface EventsPollOptions {
  /** `false` turns `events/poll` off. @default true */
  enabled?: boolean;
  /** The wait between two polls the server recommends. @default 30_000 */
  nextPollMs?: number;
  /** The most occurrences one poll returns, and the cap of a request's `maxEvents`. @default 100 */
  maxEvents?: number;
}

export interface EventsPushOptions {
  /** `false` turns `events/stream` off. @default true */
  enabled?: boolean;
  /**
   * How often an open stream sends a heartbeat with its cursor. A client may ask for a shorter interval, of 5 seconds at
   * least. @default 25_000
   */
  heartbeatMs?: number;
}

/**
 * Server-level events configuration (`@FrontMcp({ events })`). A key it does not know, at any level, fails the
 * server's start with that key and where it is, such as `events.subscriptions: Unrecognized key: "maxPerPrincpal"`.
 */
export interface EventsConfigOptions {
  /** `false` turns events off although apps declare them. They are on whenever an app declares one. */
  enabled?: boolean;
  /** Default `'auto'`: a caller detected as OpenAI gets the design-sketch dialect, every other caller SEP-3415. */
  compat?: EventsCompat;
  store?: EventsStoreOptions;
  subscriptions?: EventSubscriptionsOptions;
  webhook?: EventsWebhookOptions;
  publishEndpoint?: EventsPublishEndpointOptions;
  buffer?: EventsBufferOptions;
  poll?: EventsPollOptions;
  push?: EventsPushOptions;
  /** Also emit each published event on the server's event bus, for workflows and channels that listen. @default true */
  bridge?: boolean;
}

const positiveIntegerSchema = z.number().int().positive();

const eventsStoreSchema = sharedStoreSchema('events.store').refine((store) => store.keyPrefix !== '', {
  message: 'events.store.keyPrefix must not be empty',
  path: ['keyPrefix'],
});

const eventSubscriptionsSchema = z
  .object({
    defaultTtlMs: positiveIntegerSchema.optional().default(3_600_000),
    maxTtlMs: positiveIntegerSchema.optional().default(86_400_000),
    minTtlMs: positiveIntegerSchema.optional().default(60_000),
    allowNoExpiry: z.boolean().optional().default(false),
    maxPerPrincipal: positiveIntegerSchema.optional().default(100),
    maxBytesPerPrincipal: positiveIntegerSchema.optional().default(1_048_576),
    maxCursorLength: positiveIntegerSchema
      .min(LONGEST_BUFFER_CURSOR_LENGTH, {
        message: `events.subscriptions.maxCursorLength must be at least ${LONGEST_BUFFER_CURSOR_LENGTH}, the length of the server's own cursors`,
      })
      .optional()
      .default(4096),
    reauthorizeEveryMs: positiveIntegerSchema.optional().default(300_000),
    suspendedTtlMs: positiveIntegerSchema.optional().default(604_800_000),
    setupLeaseMs: positiveIntegerSchema.optional().default(60_000),
  } satisfies RawZodShape<EventSubscriptionsOptions>)
  .strict()
  .refine((ttl) => ttl.minTtlMs <= ttl.defaultTtlMs && ttl.defaultTtlMs <= ttl.maxTtlMs, {
    message: 'events.subscriptions needs minTtlMs <= defaultTtlMs <= maxTtlMs; set the three together',
  });

const eventsWebhookVerificationSchema = z
  .object({
    cacheTtlMs: positiveIntegerSchema.optional().default(3_600_000),
    timeoutMs: positiveIntegerSchema.optional().default(10_000),
    maxAttemptsPerHost: positiveIntegerSchema.optional().default(10),
  } satisfies RawZodShape<EventsWebhookVerificationOptions>)
  .strict();

const eventsWebhookDeliverySchema = z
  .object({
    timeoutMs: positiveIntegerSchema.optional().default(10_000),
    maxAttempts: positiveIntegerSchema.optional().default(5),
    retryWindowMs: positiveIntegerSchema.optional().default(900_000),
    backoffMs: positiveIntegerSchema.optional(),
    maxBackoffMs: positiveIntegerSchema.optional(),
    concurrency: positiveIntegerSchema.optional().default(defaultDeliveryConcurrency),
    concurrencyPerSubscriber: positiveIntegerSchema.optional(),
    reservedForHighPriority: z.number().int().nonnegative().optional(),
  } satisfies RawZodShape<EventsWebhookDeliveryOptions>)
  .strict()
  .refine(({ backoffMs = 0, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS }) => backoffMs <= maxBackoffMs, {
    message: 'events.webhook.delivery needs backoffMs <= maxBackoffMs',
  })
  .refine((delivery) => (delivery.reservedForHighPriority ?? 0) < deliverySlotsPerSubscriber(delivery), {
    message:
      'events.webhook.delivery.reservedForHighPriority must be less than the slots of one subscriber ' +
      '(concurrencyPerSubscriber, by default a quarter of concurrency, which is 16, and 6 on a Cloudflare Worker), ' +
      'so normal deliveries keep one',
  });

const eventsWebhookSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    allowedCallbacks: z.array(z.string().url()).optional().default([]),
    unsafeAllowLocalCallbacks: z.boolean().optional().default(false),
    verification: eventsWebhookVerificationSchema
      .optional()
      .transform((verification) => verification ?? eventsWebhookVerificationSchema.parse({})),
    delivery: eventsWebhookDeliverySchema
      .optional()
      .transform((delivery) => delivery ?? eventsWebhookDeliverySchema.parse({})),
    rotationGraceMs: positiveIntegerSchema.optional().default(300_000),
  } satisfies RawZodShape<EventsWebhookOptions>)
  .strict();

/** An optional `authorities` rule of the publish endpoint: a profile name, a list of names or a policy. */
function authoritiesRuleSchema(option: string) {
  return z
    .custom<AuthoritiesMetadata>((rule) => typeof rule === 'string' || (typeof rule === 'object' && rule !== null), {
      message: `${option} must be a profile name, a list of names or a policy`,
    })
    .optional();
}

/** Literal segments only: the endpoint is one path, without parameters, a query or a fragment. */
const PUBLISH_ENDPOINT_PATH = /^\/[^?#\s*(){}:]*$/;

const eventsPublishEndpointSchema = z
  .object({
    enabled: z.boolean().optional().default(false),
    path: z
      .string()
      .regex(PUBLISH_ENDPOINT_PATH, 'events.publishEndpoint.path must start with "/" and hold literal segments only')
      .optional()
      .default('/events/publish'),
    secret: z
      .string()
      .min(
        EVENT_PUBLISH_SECRET_MIN_LENGTH,
        `events.publishEndpoint.secret must be at least ${EVENT_PUBLISH_SECRET_MIN_LENGTH} characters ` +
          '(make one with: openssl rand -hex 32)',
      )
      .optional(),
    authorities: authoritiesRuleSchema('events.publishEndpoint.authorities'),
    crossTenant: authoritiesRuleSchema('events.publishEndpoint.crossTenant'),
  } satisfies RawZodShape<EventsPublishEndpointOptions>)
  .strict()
  .refine((endpoint) => endpoint.secret === undefined || endpoint.authorities === undefined, {
    message:
      'events.publishEndpoint takes secret or authorities, not both: a signed request names no caller for a rule ' +
      'to check',
  })
  .refine((endpoint) => endpoint.crossTenant === undefined || endpoint.authorities !== undefined, {
    message: 'events.publishEndpoint.crossTenant needs authorities: a signed request names no caller with a tenant',
  });

const eventsBufferSchema = z
  .object({
    maxAgeMs: positiveIntegerSchema.optional().default(600_000),
    maxEvents: positiveIntegerSchema.optional().default(10_000),
  } satisfies RawZodShape<EventsBufferOptions>)
  .strict();

const eventsPollSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    nextPollMs: positiveIntegerSchema.optional().default(30_000),
    maxEvents: positiveIntegerSchema.optional().default(100),
  } satisfies RawZodShape<EventsPollOptions>)
  .strict();

const eventsPushSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    heartbeatMs: positiveIntegerSchema.optional().default(25_000),
  } satisfies RawZodShape<EventsPushOptions>)
  .strict();

export const eventsConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    compat: z.enum(['auto', 'sep-3415', 'sketch']).optional().default('auto'),
    store: eventsStoreSchema.optional(),
    subscriptions: eventSubscriptionsSchema
      .optional()
      .transform((subscriptions) => subscriptions ?? eventSubscriptionsSchema.parse({})),
    webhook: eventsWebhookSchema.optional().transform((webhook) => webhook ?? eventsWebhookSchema.parse({})),
    publishEndpoint: eventsPublishEndpointSchema
      .optional()
      .transform((publishEndpoint) => publishEndpoint ?? eventsPublishEndpointSchema.parse({})),
    buffer: eventsBufferSchema.optional().transform((buffer) => buffer ?? eventsBufferSchema.parse({})),
    poll: eventsPollSchema.optional().transform((poll) => poll ?? eventsPollSchema.parse({})),
    push: eventsPushSchema.optional().transform((push) => push ?? eventsPushSchema.parse({})),
    bridge: z.boolean().optional().default(true),
  } satisfies RawZodShape<EventsConfigOptions>)
  .strict();

/** The events configuration with its defaults applied. */
export type EventsConfig = z.infer<typeof eventsConfigSchema>;
