import { internalZ as z } from '@frontmcp/lazy-zod';
import { entryAvailabilitySchema, type EntryAvailability } from '@frontmcp/utils';

import { type EventAudience } from '../interfaces/event.interface';
import { type ToolType } from '../interfaces/tool.interface';
import { type RawZodShape } from '../types';

// ============================================
// Channel Source Configuration
// ============================================

/** The shortest secret a webhook channel's `auth` may have. */
const MIN_CHANNEL_WEBHOOK_SECRET_LENGTH = 32;

/**
 * How a webhook channel knows a request comes from its sender.
 *
 * - `hmac`: the request carries `X-FrontMCP-Timestamp` (Unix seconds) and `X-FrontMCP-Signature: v1=<hex>`, the
 *   HMAC-SHA256 keyed with `secret` of the timestamp, a `.`, and the body's bytes as sent; the scheme of workflow
 *   webhooks. A timestamp more than five minutes off, or a signature accepted before, by any instance that shares the
 *   server's store (`redis`, `sqlite`, `events.store`), is refused.
 * - `bearer`: the request carries `Authorization: Bearer <secret>`.
 */
export type ChannelWebhookAuth = { type: 'hmac'; secret: string } | { type: 'bearer'; secret: string };

/**
 * A webhook request, as `verify` and `onEvent()` get it.
 */
export interface ChannelWebhookRequest {
  /** The parsed request body */
  body: unknown;
  /** The bytes the body was parsed from; unset when the host did not keep them (on Express: not JSON or a form) */
  rawBody?: Uint8Array;
  /** Request headers (lowercase keys) */
  headers: Record<string, string | string[] | undefined>;
  /** HTTP method */
  method: string;
  /** Query parameters */
  query?: Record<string, string>;
}

/**
 * Webhook source — registers an HTTP POST endpoint that receives external events.
 *
 * Set `auth`, `verify`, or both, so only your sender's requests reach the channel: a request that fails is answered
 * 401 before `onEvent()` runs. A webhook channel with neither refuses to start unless it sets `public: true`.
 *
 * @example
 * ```typescript
 * source: { type: 'webhook', path: '/hooks/deploy', auth: { type: 'hmac', secret: deployHookSecret } }
 * source: { type: 'webhook', path: '/hooks/github', verify: (request) => checkGitHubSignature(request) }
 * ```
 */
export interface ChannelWebhookSource {
  type: 'webhook';
  /** HTTP path for the webhook endpoint (e.g., '/hooks/deploy') */
  path: string;
  /** The secret requests are signed or sent with, at least 32 characters. */
  auth?: ChannelWebhookAuth;
  /** Your own check of a request: `true` lets it reach the channel; a signature check refuses an unset `rawBody`. */
  verify?: (request: ChannelWebhookRequest) => boolean | Promise<boolean>;
  /** Accept requests from any sender when the channel has no `auth` or `verify`; without either, it must be set. */
  public?: boolean;
}

/**
 * App event source — subscribes to in-process events via the ChannelEventBus.
 *
 * Use it for a name your code emits on the bus by hand (`scope.channelEventBus.emit()`). For an event the server
 * publishes (`@Event`), set the event's `channel` option instead: it needs no channel, and each session is told only
 * what its caller may see. A channel named after a published event still works, and tells every connected session.
 */
export interface ChannelAppEventSource {
  type: 'app-event';
  /** Event name to subscribe to */
  event: string;
}

/**
 * Agent completion source — auto-pushes when agents finish execution.
 */
export interface ChannelAgentCompletionSource {
  type: 'agent-completion';
  /** Optional filter: only notify for these agent IDs */
  agentIds?: string[];
}

/**
 * Job completion source — auto-pushes when jobs/workflows complete.
 */
export interface ChannelJobCompletionSource {
  type: 'job-completion';
  /** Optional filter: only notify for these job names */
  jobNames?: string[];
}

/**
 * Manual source — programmatic push only via scope.channelNotifications.
 */
export interface ChannelManualSource {
  type: 'manual';
}

/**
 * Service connector source — channel maintains a persistent connection to an external service.
 * The channel's `onConnect()` establishes the connection and `onDisconnect()` tears it down.
 * Claude sends messages via the channel's declared tools, and incoming messages trigger `onEvent()`.
 *
 * @example WhatsApp service connector
 * ```typescript
 * @Channel({
 *   name: 'whatsapp',
 *   source: { type: 'service', service: 'whatsapp-business' },
 *   tools: [SendWhatsAppTool],
 *   twoWay: true,
 * })
 * ```
 */
export interface ChannelServiceSource {
  type: 'service';
  /** Human-readable service identifier (e.g., 'whatsapp-business', 'telegram-bot', 'slack') */
  service: string;
}

/**
 * File watcher source — for a channel that defines no `onConnect()`, the framework watches `paths` while the channel
 * is connected (with `watchFiles` from `@frontmcp/utils`) and hands each file event to `onEvent()` as a
 * `ChannelFileEvent`.
 *
 * A channel that defines its own `onConnect()` watches by itself, as before 1.12: `onConnect()` and `onDisconnect()`
 * run, the framework watches nothing, and `paths` and `events` are a label for it.
 *
 * Nothing is watched in a serverless, edge or browser runtime. A build that boots the server only to read it
 * registers no channel, so it watches nothing either.
 *
 * @example Watch a log folder
 * ```typescript
 * @Channel({
 *   name: 'log-watcher',
 *   source: { type: 'file-watcher', paths: ['./logs'], events: ['change', 'create'] },
 * })
 * class LogWatcherChannel extends ChannelContext {
 *   async onEvent(payload: unknown): Promise<ChannelNotification> {
 *     const { event, path } = payload as ChannelFileEvent;
 *     return { content: `${event}: ${path}` };
 *   }
 * }
 * ```
 */
export interface ChannelFileWatcherSource {
  type: 'file-watcher';
  /**
   * Files or directories to watch, absolute or relative to the working directory. A directory is watched for its
   * direct files. A path that does not exist yet is watched from the moment it appears. Globs are not expanded.
   */
  paths: string[];
  /**
   * The kinds of file event to hand to the channel. Default: every kind. A renamed file is a `delete` of its old
   * path and a `create` of its new one, so `rename` selects both.
   */
  events?: Array<'change' | 'create' | 'delete' | 'rename'>;
}

/**
 * What `onEvent()` gets from a `file-watcher` source.
 */
export interface ChannelFileEvent {
  /** What happened to the file: it appeared, its content changed, or it is gone. */
  event: 'create' | 'change' | 'delete';
  /** The absolute path of the file. */
  path: string;
}

/**
 * Discriminated union of all channel source configurations.
 */
export type ChannelSourceConfig =
  | ChannelWebhookSource
  | ChannelAppEventSource
  | ChannelAgentCompletionSource
  | ChannelJobCompletionSource
  | ChannelManualSource
  | ChannelServiceSource
  | ChannelFileWatcherSource;

// ============================================
// Channel Notification Type
// ============================================

/**
 * Who a channel message is for: the signed-in callers an `EventAudience` names (a subject, a tenant, roles), or
 * `'everyone'`, every subscribed session. On a server with `auth.tenant` each message needs one, from the notification
 * or the channel; a message without one is not sent.
 */
export type ChannelAudience = EventAudience | 'everyone';

/**
 * The notification payload sent to Claude Code sessions.
 * Maps to `notifications/claude/channel` params.
 */
export interface ChannelNotification {
  /** The notification content (appears inside <channel> tags in Claude) */
  content: string;
  /**
   * Optional metadata key-value pairs (become XML attributes on the <channel> tag). A value that is `undefined` or
   * `null` is left out, an object is sent as its JSON, and any other value as a string.
   */
  meta?: Record<string, unknown>;
  /** Who this message is for, in place of the channel's `audience`. */
  audience?: ChannelAudience;
}

// ============================================
// Channel Metadata
// ============================================

declare global {
  /**
   * Declarative metadata extends for the Channel decorator.
   */
  interface ExtendFrontMcpChannelMetadata {}
}

/**
 * Declarative metadata describing a notification channel.
 *
 * @example
 * ```typescript
 * @Channel({
 *   name: 'deploy-alerts',
 *   description: 'CI/CD deployment notifications',
 *   source: { type: 'webhook', path: '/hooks/deploy' },
 *   twoWay: true,
 *   meta: { team: 'platform' },
 * })
 * ```
 */
export interface ChannelMetadata extends ExtendFrontMcpChannelMetadata {
  /**
   * Unique name for the channel.
   * Used as the source identifier in channel notifications.
   */
  name: string;

  /**
   * Human-readable description of what this channel does.
   * Included in the server instructions sent to Claude Code.
   */
  description?: string;

  /**
   * The source that feeds events into this channel.
   */
  source: ChannelSourceConfig;

  /**
   * Whether this channel supports two-way communication.
   * When true, a reply tool is auto-registered so Claude can send messages back.
   * @default false
   */
  twoWay?: boolean;

  /**
   * Static metadata appended to every notification from this channel.
   * Keys must be valid identifiers (letters, digits, underscores).
   */
  meta?: Record<string, string>;

  /**
   * Who this channel's messages are for, unless a notification names its own `audience`. Unset, a message goes to
   * every subscribed session, except on a server with `auth.tenant`, where a message without an audience is not sent.
   *
   * @example
   * ```typescript
   * audience: { tenantId: 'acme' }
   * audience: 'everyone'
   * ```
   */
  audience?: ChannelAudience;

  /**
   * Event replay configuration.
   * When enabled, the channel keeps its latest global notifications in a buffer. The SDK does not send the buffer
   * to a session that connects: send it with `ChannelInstance.replayBufferedEvents(sessionId)`, such as from a tool.
   *
   * The buffer is in-memory by default. For persistence across restarts, provide an
   * external store via `onConnect()`.
   *
   * @example
   * ```typescript
   * @Channel({
   *   name: 'ci-alerts',
   *   source: { type: 'webhook', path: '/hooks/ci' },
   *   replay: { enabled: true, maxEvents: 100 },
   * })
   * ```
   */
  replay?: {
    /** Enable event buffering for replay */
    enabled: boolean;
    /** Maximum number of events to buffer (default: 50) */
    maxEvents?: number;
  };

  /**
   * Tools contributed by this channel.
   * These tools are auto-registered in the scope's tool registry and give Claude
   * the ability to send messages or perform actions through the channel's service.
   *
   * For service connectors (source: { type: 'service' }), these tools represent the
   * outbound side of the channel — Claude calls them to send messages, and incoming
   * responses arrive back through the channel's `onEvent()` as notifications.
   *
   * @example
   * ```typescript
   * @Channel({
   *   name: 'whatsapp',
   *   source: { type: 'service', service: 'whatsapp-business' },
   *   tools: [SendWhatsAppMessageTool],
   *   twoWay: true,
   * })
   * ```
   */
  tools?: ToolType[];

  /**
   * Tags for categorization and filtering.
   */
  tags?: string[];

  /**
   * Environment availability constraint.
   */
  availableWhen?: EntryAvailability;
}

// ============================================
// Zod Schemas
// ============================================

const channelWebhookSecretSchema = z.string().min(MIN_CHANNEL_WEBHOOK_SECRET_LENGTH);

const audienceNamesSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

/** A channel audience: `'everyone'`, or one that names a subject, a tenant or roles. */
const channelAudienceSchema = z.union([
  z.literal('everyone'),
  z
    .object({
      sub: audienceNamesSchema.optional(),
      tenantId: audienceNamesSchema.optional(),
      roles: z
        .object({
          any: z.array(z.string().min(1)).min(1).optional(),
          all: z.array(z.string().min(1)).min(1).optional(),
        })
        .optional(),
    })
    .strict()
    .refine(
      (audience) =>
        audience.sub !== undefined ||
        audience.tenantId !== undefined ||
        audience.roles?.any !== undefined ||
        audience.roles?.all !== undefined,
      "An audience names a sub, a tenantId or roles; use 'everyone' for every subscribed session",
    ),
]);

const channelWebhookSourceSchema = z.object({
  type: z.literal('webhook'),
  path: z.string().min(1),
  auth: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('hmac'), secret: channelWebhookSecretSchema }),
      z.object({ type: z.literal('bearer'), secret: channelWebhookSecretSchema }),
    ])
    .optional(),
  verify: z
    .custom<ChannelWebhookSource['verify']>((value) => typeof value === 'function', 'verify must be a function')
    .optional(),
  public: z.boolean().optional(),
});

const channelAppEventSourceSchema = z.object({
  type: z.literal('app-event'),
  event: z.string().min(1),
});

const channelAgentCompletionSourceSchema = z.object({
  type: z.literal('agent-completion'),
  agentIds: z.array(z.string().min(1)).optional(),
});

const channelJobCompletionSourceSchema = z.object({
  type: z.literal('job-completion'),
  jobNames: z.array(z.string().min(1)).optional(),
});

const channelManualSourceSchema = z.object({
  type: z.literal('manual'),
});

const channelServiceSourceSchema = z.object({
  type: z.literal('service'),
  service: z.string().min(1),
});

const channelFileWatcherSourceSchema = z.object({
  type: z.literal('file-watcher'),
  paths: z.array(z.string().min(1)).min(1),
  events: z.array(z.enum(['change', 'create', 'delete', 'rename'])).optional(),
});

export const channelSourceConfigSchema = z.discriminatedUnion('type', [
  channelWebhookSourceSchema,
  channelAppEventSourceSchema,
  channelAgentCompletionSourceSchema,
  channelJobCompletionSourceSchema,
  channelManualSourceSchema,
  channelServiceSourceSchema,
  channelFileWatcherSourceSchema,
]);

/**
 * Regex for valid meta key identifiers (letters, digits, underscores).
 * Per Claude Code channels spec: keys must be valid identifiers.
 */
const META_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const channelMetaSchema = z.record(
  z.string().regex(META_KEY_PATTERN, 'Meta keys must be valid identifiers (letters, digits, underscores)'),
  z.string(),
);

export const frontMcpChannelMetadataSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    source: channelSourceConfigSchema,
    twoWay: z.boolean().optional().default(false),
    meta: channelMetaSchema.optional(),
    audience: channelAudienceSchema.optional(),
    replay: z
      .object({
        enabled: z.boolean(),
        maxEvents: z.number().min(1).optional().default(50),
      })
      .optional(),
    tools: z.array(z.any()).optional(),
    tags: z.array(z.string().min(1)).optional(),
    availableWhen: entryAvailabilitySchema.optional(),
  } satisfies RawZodShape<ChannelMetadata, ExtendFrontMcpChannelMetadata>)
  .passthrough();

/**
 * Channel notification payload schema.
 */
export const channelNotificationSchema = z.object({
  content: z.string().min(1),
  meta: channelMetaSchema.optional(),
  audience: channelAudienceSchema.optional(),
});

// ============================================
// Channels Config (for @FrontMcp metadata)
// ============================================

/**
 * Channels configuration at the server level.
 */
export interface ChannelsConfigOptions {
  /** Enable the channels system. `false` also turns off the `channel` option of events. */
  enabled: boolean;
  /** Default metadata appended to all channel notifications */
  defaultMeta?: Record<string, string>;
  /**
   * Refuse `channel-reply` to a request without a session (MCP 2026-07-28, stateless HTTP, an in-process call
   * without one); `false` lets it reply through any two-way channel with its own `meta`. A request with a session
   * replies only with the `reply_token` of a message that session received, either way.
   * @default true
   */
  replyRequiresSubscription?: boolean;
}

export type ChannelsConfigInput = ChannelsConfigOptions;

export const channelsConfigSchema = z.object({
  enabled: z.boolean(),
  defaultMeta: channelMetaSchema.optional(),
  replyRequiresSubscription: z.boolean().optional(),
});
