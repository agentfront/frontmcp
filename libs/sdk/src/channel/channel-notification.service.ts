// file: libs/sdk/src/channel/channel-notification.service.ts

import { type McpServer } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

import { type EventSubscriber, type FrontMcpLogger } from '../common';
import type { ChannelAudience } from '../common/metadata/channel.metadata';
import {
  hasExpiredCaller,
  isChannelCapableSession,
  type NotificationService,
  type RegisteredServer,
  type SessionCaller,
} from '../notification/notification.service';
import { reachesCaller } from './channel-audience';
import { CHANNEL_NOTIFICATION_METHOD, channelMetaOf, channelMetaValuesOf } from './channel.utils';

/**
 * Metadata accompanying a channel notification.
 *
 * `source` is the channel name and is required — it drives subscription
 * enforcement, so a missing source would let any caller bypass per-channel
 * isolation. Encoded as a TypeScript requirement so callers can't omit it
 * by accident; the runtime check remains as a defense-in-depth assertion.
 */
export interface ChannelNotificationMeta {
  source: string;
  [key: string]: string;
}

/** Receives the channel notifications a session-less stream listens to. */
export type ChannelStreamListener = (content: string, meta: ChannelNotificationMeta) => void;

/** A notification as it is sent: every `meta` value a string, `source` the channel's name. */
export interface SentChannelNotification {
  content: string;
  meta: ChannelNotificationMeta;
  /** Who it is for; unset, every subscribed session. */
  audience?: ChannelAudience;
}

/** A message a session answers now, whose reply token is used up. */
export interface AnsweredChannelMessage extends SentChannelNotification {
  /** Let the token be used again, after a reply that did not go out. */
  giveBack: () => void;
}

/** What the `channels:send-notification` flow takes. */
export interface ChannelSendInput {
  channelName: string;
  content: string;
  meta?: Record<string, unknown>;
  /** Deliver to this session only. */
  targetSessionId?: string;
  /** Who it is for, in place of the channel's `audience`. */
  audience?: ChannelAudience;
}

/** How the service reads a session's caller, and which channels take replies. */
export interface ChannelDeliveryOptions {
  /** The signed-in caller a session or stream was last seen with; undefined for an anonymous one. */
  readerOf?: (caller: SessionCaller | undefined) => EventSubscriber | undefined;
  /** Whether a session or stream last seen with this caller may be sent the messages of a channel; unset, every one. */
  mayReceive?: (channelName: string, caller: SessionCaller | undefined) => boolean;
  /** Whether a channel takes replies: each of its messages then carries a `reply_token` for the session it reaches. */
  takesReplies?: (channelName: string) => boolean;
}

/** The `meta` key of the token a session answers a message of a two-way channel with (`channel-reply`). */
export const REPLY_TOKEN_META_KEY = 'reply_token';

/** The most reply tokens a session keeps: a new one drops the oldest. */
const MAX_REPLY_TOKENS_PER_SESSION = 256;

/**
 * Service responsible for sending channel notifications to subscribed Claude Code sessions.
 *
 * **Session-scoped delivery:** Notifications are ONLY sent to sessions that:
 * 1. Are channel capable: the stdio session, or one whose client declared `experimental: { 'claude/channel': {} }`
 * 2. Are subscribed to the specific channel via `subscribeChannel()`
 * 3. Were last seen with credentials that have not expired since (`hasExpiredCaller()`)
 * 4. Were last seen with a token that may use the channel's app (`authorized_apps`), where tokens are limited to apps
 *
 * This prevents data leaking between sessions — each session only receives
 * notifications from channels it has explicitly subscribed to.
 */
export class ChannelNotificationService {
  private readonly logger: FrontMcpLogger;
  private readonly serverMeta: Readonly<Record<string, string>>;
  /** MCP 2026-07-28 `subscriptions/listen` streams, which have no session, by the channels they listen to. */
  private readonly streamListeners = new Set<{
    channels: ReadonlySet<string>;
    deliver: ChannelStreamListener;
    caller?: SessionCaller;
  }>();

  /**
   * @param defaultMeta - The server's `channels.defaultMeta`, added under every notification's own meta.
   * @param sendThroughFlow - Runs the `channels:send-notification` flow; the scope passes it so that
   *   `send()` is hookable like every other channel notification.
   */
  constructor(
    private readonly notificationService: NotificationService,
    logger: FrontMcpLogger,
    defaultMeta?: Record<string, string>,
    private readonly sendThroughFlow?: (input: ChannelSendInput) => Promise<unknown>,
    private readonly delivery: ChannelDeliveryOptions = {},
  ) {
    this.logger = logger.child('ChannelNotificationService');
    this.serverMeta = { ...(defaultMeta ?? {}) };
  }

  /** The server's `channels.defaultMeta`, added under every notification's own meta. */
  get defaultMeta(): Readonly<Record<string, string>> {
    return this.serverMeta;
  }

  /**
   * Send a channel notification to all sessions subscribed to this channel.
   * Only sends to sessions that both support channels AND are subscribed to
   * the specific channel name.
   *
   * @param content - The notification content
   * @param meta - Metadata (must include `source` for the channel name); a key Claude Code would drop is made safe
   * @param audience - Who it is for: sessions whose caller it does not name get nothing; unset, every one
   */
  sendToSubscribedSessions(content: string, meta: ChannelNotificationMeta, audience?: ChannelAudience): void {
    const channelName = meta.source;
    if (!channelName) {
      this.logger.warn('Cannot send channel notification without source in meta');
      return;
    }

    const safeMeta = this.safeMetaOf(meta);
    for (const listener of this.streamListeners) {
      if (listener.channels.has(channelName) && this.reaches(channelName, audience, listener.caller)) {
        listener.deliver(content, safeMeta);
      }
    }

    const subscribers = this.notificationService.getSubscribersForChannel(channelName);
    if (subscribers.length === 0) {
      this.logger.verbose(`No subscribers for channel "${channelName}", notification buffered only`);
      return;
    }

    const recipients = new Map<string, RegisteredServer>();
    for (const sessionId of subscribers) {
      const registered = this.notificationService.getRegisteredServer(sessionId);
      if (
        registered !== undefined &&
        isChannelCapableSession(registered) &&
        !hasExpiredCaller(registered) &&
        this.reaches(channelName, audience, registered.caller)
      ) {
        recipients.set(sessionId, registered);
      }
    }
    if (this.takesReplies(channelName)) {
      for (const [sessionId, registered] of recipients)
        this.deliverTo(sessionId, registered, content, safeMeta, audience);
    } else if (recipients.size > 0) {
      // One pass over the registered sessions for all recipients, not one per subscriber
      this.notificationService.sendCustomNotification(
        CHANNEL_NOTIFICATION_METHOD,
        { content, meta: safeMeta },
        (session) => recipients.has(session.sessionId),
      );
    }

    this.logger.verbose(`Sent channel "${channelName}" notification to ${subscribers.length} subscriber(s)`);
  }

  /**
   * Deliver the global notifications of `channelNames` to a listener with no session: an MCP
   * 2026-07-28 `subscriptions/listen` stream. Session-targeted notifications never reach it, nor a notification whose
   * audience does not name the stream's caller. It gets no reply tokens.
   *
   * @param caller - Who opened the stream; unset, an anonymous caller
   * @returns A function that stops the delivery
   */
  listen(channelNames: readonly string[], deliver: ChannelStreamListener, caller?: SessionCaller): () => void {
    const listener = { channels: new Set(channelNames), deliver, caller };
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  /**
   * Send a channel notification to a specific session (if it supports channels
   * and is subscribed to the channel).
   *
   * @param sessionId - The target session
   * @param content - The notification content
   * @param meta - Metadata key-value pairs
   * @param audience - Who it is for: a session whose caller it does not name gets nothing
   * @returns true if the notification was sent
   */
  sendToSession(
    sessionId: string,
    content: string,
    meta: ChannelNotificationMeta,
    audience?: ChannelAudience,
  ): boolean {
    const registered = this.notificationService.getRegisteredServer(sessionId);
    if (!registered) {
      this.logger.warn(`Cannot send channel notification to unregistered session: ${sessionId.slice(0, 20)}...`);
      return false;
    }

    if (!isChannelCapableSession(registered)) {
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... does not support channels, skipping`);
      return false;
    }

    if (hasExpiredCaller(registered)) {
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... was last seen with expired credentials, skipping`);
      return false;
    }

    // Targeted sends MUST carry a `meta.source` so subscription enforcement can
    // run. Letting messages through without it would let any caller bypass the
    // subscription check, so missing-source is treated as a programming error
    // and we fail closed rather than emitting an unfiltered notification.
    const channelName = meta.source;
    if (!channelName) {
      this.logger.error(
        `Channel notification rejected for session ${sessionId.slice(0, 20)}...: meta.source is required`,
      );
      return false;
    }
    if (!this.notificationService.isChannelSubscribed(sessionId, channelName)) {
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... not subscribed to channel "${channelName}", skipping`);
      return false;
    }
    if (!this.reaches(channelName, audience, registered.caller)) {
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... may not be sent a "${channelName}" message, skipping`);
      return false;
    }

    this.deliverTo(sessionId, registered, content, this.safeMetaOf(meta), audience);
    return true;
  }

  /**
   * Take the message of a channel that a session answers with a reply token: its content and its `meta` as sent, without
   * the token. A message is answered once. Undefined when the channel never sent the session's caller that token, and
   * when it is used up or dropped.
   *
   * @param connection - The connection that answers, when another one may have the session (in process)
   */
  takeAnswered(
    sessionId: string,
    channelName: string,
    replyToken: string,
    connection?: McpServer,
  ): AnsweredChannelMessage | undefined {
    const tokens = this.notificationService.getRegisteredServer(sessionId, connection)?.replyTokens;
    const message = tokens?.get(replyToken);
    if (!tokens || message?.meta.source !== channelName) return undefined;
    tokens.delete(replyToken);
    return { ...message, giveBack: () => this.keepReplyToken(tokens, replyToken, message) };
  }

  /** Send to one session; a message of a two-way channel carries a reply token bound to that session. */
  private deliverTo(
    sessionId: string,
    registered: RegisteredServer,
    content: string,
    meta: ChannelNotificationMeta,
    audience: ChannelAudience | undefined,
  ): void {
    const sentMeta = this.takesReplies(meta.source)
      ? { ...meta, [REPLY_TOKEN_META_KEY]: this.mintReplyToken(registered, { content, meta, audience }) }
      : meta;
    this.notificationService.sendCustomNotificationToSession(sessionId, CHANNEL_NOTIFICATION_METHOD, {
      content,
      meta: sentMeta,
    });
  }

  private mintReplyToken(registered: RegisteredServer, message: SentChannelNotification): string {
    const tokens = (registered.replyTokens ??= new Map());
    const token = randomUUID();
    this.keepReplyToken(tokens, token, message);
    return token;
  }

  /** Keep a token as the newest of its connection, and drop the oldest past the limit. */
  private keepReplyToken(
    tokens: Map<string, SentChannelNotification>,
    token: string,
    message: SentChannelNotification,
  ): void {
    tokens.set(token, message);
    if (tokens.size > MAX_REPLY_TOKENS_PER_SESSION) tokens.delete(tokens.keys().next().value as string);
  }

  private takesReplies(channelName: string): boolean {
    return this.delivery.takesReplies?.(channelName) === true;
  }

  /** Whether a message of the channel for `audience` may be sent to a session or stream last seen with this caller. */
  private reaches(
    channelName: string,
    audience: ChannelAudience | undefined,
    caller: SessionCaller | undefined,
  ): boolean {
    if (this.delivery.mayReceive?.(channelName, caller) === false) return false;
    if (audience === undefined || audience === 'everyone') return true;
    return reachesCaller(audience, this.delivery.readerOf?.(caller));
  }

  /**
   * The notification's `meta` with the keys Claude Code takes (see `channelMetaOf`); `source` stays the channel name,
   * and a `reply_token` of its own is dropped, as only the service mints one.
   */
  private safeMetaOf(meta: ChannelNotificationMeta): ChannelNotificationMeta {
    const { [REPLY_TOKEN_META_KEY]: _ownToken, ...safeMeta } = channelMetaOf(meta);
    return { ...safeMeta, source: meta.source };
  }

  /**
   * Send a channel notification with the given channel name as source, to the sessions subscribed to
   * that channel. It runs the hookable `channels:send-notification` flow, which adds
   * `channels.defaultMeta` and the channel's own `meta` and delivers it. A failure is logged, not thrown.
   *
   * `sendToSubscribedSessions()` and `sendToSession()` deliver directly, without the flow.
   *
   * @param channelName - The channel name (becomes the `source` attribute)
   * @param content - The notification content
   * @param additionalMeta - Additional metadata to include; a value that is not a string is sent as one
   * @param options - `audience`: who it is for, in place of the channel's (needed on a server with `auth.tenant`)
   */
  async send(
    channelName: string,
    content: string,
    additionalMeta?: Record<string, unknown>,
    options: { audience?: ChannelAudience } = {},
  ): Promise<void> {
    const { audience } = options;
    if (!this.sendThroughFlow) {
      // Not wired to a scope (constructed on its own): deliver right away.
      const ownMeta = channelMetaValuesOf(additionalMeta ?? {});
      this.sendToSubscribedSessions(content, { ...this.serverMeta, ...ownMeta, source: channelName }, audience);
      return;
    }
    try {
      await this.sendThroughFlow({ channelName, content, meta: additionalMeta, ...(audience && { audience }) });
    } catch (error) {
      this.logger.error(`Channel "${channelName}" notification failed`, { error });
    }
  }
}
