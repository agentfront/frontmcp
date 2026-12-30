// file: libs/sdk/src/channel/channel.instance.ts

import { type Token } from '@frontmcp/di';
import {
  captureRequest,
  createRequestStore,
  randomUUID,
  runRequestExclusive,
  runSharedWork,
  type RequestEntry,
} from '@frontmcp/utils';

import {
  ChannelContext,
  ChannelEntry,
  ChannelKind,
  FrontMcpLogger,
  type ChannelCtorArgs,
  type ChannelFunctionTokenRecord,
  type ChannelRecord,
  type EntryOwnerRef,
  type ScopeEntry,
} from '../common';
import type { ChannelAudience, ChannelNotification } from '../common/metadata/channel.metadata';
import { FRONTMCP_CONTEXT, FrontMcpContextStorage, type FrontMcpContext } from '../context';
import { ownRequest } from '../context/request-owner';
import { detachedRunContext } from '../job/job-context-providers';
import { FlowContextProviders } from '../provider/flow-context-providers';
import type ProviderRegistry from '../provider/provider.registry';
import { errorTextForLog, stackForLog } from '../scope/flows/log-text';
import type { ChannelNotificationService, SentChannelNotification } from './channel-notification.service';
import { wireFileWatcherSource } from './sources/file-watcher.source';

/** The request context of one event, and the storage it is entered through. */
interface EventRequest {
  readonly storage: FrontMcpContextStorage;
  readonly context: FrontMcpContext;
}

/**
 * Concrete implementation of a channel that can receive events and push notifications.
 *
 * For service connector channels (source: { type: 'service' }), maintains a persistent
 * ChannelContext that is connected on init and disconnected on teardown. A file-watcher
 * channel is connected the same way, and its declared paths are watched while it is, unless
 * it defines its own onConnect().
 *
 * **Scope Binding:** The ChannelInstance captures its scope and providers at construction time.
 */
export class ChannelInstance extends ChannelEntry {
  /** The provider registry this channel is bound to */
  private readonly _providers: ProviderRegistry;
  /** The scope this channel operates in */
  readonly scope: ScopeEntry;
  /** The notification service for pushing to Claude Code sessions */
  private _channelNotificationService?: ChannelNotificationService;
  /** Persistent context for service connectors (kept alive for the lifetime of the scope) */
  private _serviceContext?: ChannelContext;
  /** Ends the watch of a file-watcher source's paths; set while the channel is connected */
  private _stopFileWatch?: () => void;
  /** The channel's latest global notifications, kept for `replayBufferedEvents()` when replay is enabled */
  private _replayBuffer: SentChannelNotification[] = [];
  /** Maximum replay buffer size */
  private readonly _maxReplayEvents: number;
  /** The request context of the event `onEvent()` is handling, for a channel context made for no event of its own */
  private readonly _eventContext = createRequestStore<FrontMcpContext>({ perObject: true });

  constructor(record: ChannelRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.name;
    this.fullName = this.owner.id + ':' + this.name;
    this.scope = this._providers.getActiveScope();
    this._maxReplayEvents = record.metadata.replay?.maxEvents ?? 50;
    this.ready = this.initialize();
  }

  /**
   * Set the notification service reference (injected after registry init).
   */
  setNotificationService(service: ChannelNotificationService): void {
    this._channelNotificationService = service;
  }

  get providers(): ProviderRegistry {
    return this._providers;
  }

  /**
   * Whether this channel requires a persistent connection via onConnect()/onDisconnect().
   * True for service connectors and file watchers.
   */
  get isServiceConnector(): boolean {
    return this.metadata.source.type === 'service' || this.metadata.source.type === 'file-watcher';
  }

  protected async initialize(): Promise<void> {
    // Channel initialization is lightweight — no hooks to validate
  }

  /**
   * Connect the service connector (called after notification service is wired).
   * Creates a persistent context, wires pushIncoming, and calls onConnect().
   * A file-watcher source then starts watching its declared paths, unless the channel connects itself.
   */
  async connectService(): Promise<void> {
    if (!this.isServiceConnector) return;

    const logger = this._providers.get(FrontMcpLogger);
    const ctx = this.create({});

    // Each message is handled in a new request that names nobody, whoever opened the connection it arrives over. The
    // request is made in the message's turn: in a browser build, another one may be running until then.
    const nobody = { newTrace: true, withoutCredentials: false };
    ctx._pushIncoming = (payload: unknown) => {
      runRequestExclusive(() => ownRequest(this.scope, nobody).run(() => this.handleEvent(payload))).catch((err) => {
        logger.error(`Channel "${this.name}" service: pushIncoming failed`, { error: err });
      });
    };

    try {
      await ctx.onConnect();
      this._serviceContext = ctx;
      const { source } = this.metadata;
      if (source.type === 'file-watcher') {
        this._stopFileWatch = runSharedWork(() => wireFileWatcherSource(this, ctx, source, logger));
      }
      const sourceLabel = source.type === 'service' ? source.service : source.type;
      logger.info(`Channel "${this.name}" connected (${sourceLabel})`);
    } catch (err) {
      this._serviceContext = undefined;
      logger.error(`Channel "${this.name}" service failed to connect`, { error: err });
      throw err;
    }
  }

  /**
   * Disconnect the service connector (called during scope teardown).
   * The watch of a file-watcher source ends first.
   */
  async disconnectService(): Promise<void> {
    if (!this._serviceContext) return;
    this._stopFileWatch?.();
    this._stopFileWatch = undefined;

    const logger = this._providers.get(FrontMcpLogger);
    try {
      await this._serviceContext.onDisconnect();
      logger.info(`Channel "${this.name}" service disconnected`);
    } catch (err) {
      logger.error(`Channel "${this.name}" service failed to disconnect`, { error: err });
    }
    this._serviceContext = undefined;
  }

  /**
   * Forgets the channel's async store. Its scope calls this when the channels are torn down.
   * @internal
   */
  close(): void {
    this._eventContext.unregister();
  }

  /**
   * Get the persistent service context (for service connectors only).
   */
  get serviceContext(): ChannelContext | undefined {
    return this._serviceContext;
  }

  /**
   * Create a ChannelContext for handling an event.
   *
   * @param event - The request context of that event, which `this.context` is for as long as the context is used
   */
  create(authInfo: Partial<Record<string, unknown>>, event?: FrontMcpContext): ChannelContext {
    const logger = this._providers.get(FrontMcpLogger);
    const ctorArgs: ChannelCtorArgs = {
      metadata: this.metadata,
      providers: new ChannelProviders(this._providers, () => event ?? this._eventContext.getStore()),
      logger,
      authInfo,
    };

    switch (this.record.kind) {
      case ChannelKind.FUNCTION: {
        const fnRecord = this.record as ChannelFunctionTokenRecord;
        const handler = fnRecord.provide();
        return new FunctionChannelContext(ctorArgs, handler);
      }
      case ChannelKind.CLASS_TOKEN: {
        // Class-based channel: instantiate directly (same pattern as ToolInstance)
        return new this.record.provide(ctorArgs) as ChannelContext;
      }
      default:
        throw new Error(`Unknown channel kind: ${(this.record as { kind: string }).kind}`);
    }
  }

  /**
   * Whether replay buffering is enabled for this channel.
   */
  get replayEnabled(): boolean {
    return this.metadata.replay?.enabled === true;
  }

  /**
   * Get the current replay buffer contents (read-only).
   */
  get replayBuffer(): readonly SentChannelNotification[] {
    return this._replayBuffer;
  }

  /**
   * Push a notification to subscribed Claude Code sessions, through the hookable
   * `channels:send-notification` flow. The flow adds the server's `channels.defaultMeta` and this
   * channel's `meta` under the notification's own, buffers it for replay, and delivers it. A failure
   * is logged, not thrown.
   *
   * **Session isolation:** If `targetSessionId` is provided, the notification is sent
   * ONLY to that specific session. This prevents session-scoped data (job results,
   * agent outputs) from leaking to other connected sessions.
   *
   * If `targetSessionId` is undefined, the notification goes to ALL subscribed sessions
   * (appropriate for global events like webhooks, file changes, etc.).
   *
   * @param content - The notification content
   * @param meta - Additional metadata; a value that is not a string is sent as one
   * @param targetSessionId - If set, deliver ONLY to this session
   * @param audience - Who it is for, in place of the channel's `audience`
   */
  async pushNotification(
    content: string,
    meta?: Record<string, unknown>,
    targetSessionId?: string,
    audience?: ChannelAudience,
  ): Promise<void> {
    try {
      await this.scope.runFlow('channels:send-notification', {
        channelName: this.name,
        content,
        meta,
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(audience ? { audience } : {}),
      });
    } catch (err) {
      this._providers.get(FrontMcpLogger).error(`Channel "${this.name}" failed to send a notification`, { error: err });
    }
  }

  /**
   * Keep a delivered global notification for sessions that connect later (when replay is enabled).
   * Called by the `channels:send-notification` flow.
   *
   * @internal
   */
  recordForReplay(notification: SentChannelNotification): void {
    if (!this.replayEnabled) return;
    this._replayBuffer.push(notification);
    while (this._replayBuffer.length > this._maxReplayEvents) {
      this._replayBuffer.shift();
    }
  }

  /**
   * Send the buffered notifications to one session, each with `replayed: 'true'` in its meta.
   * Nothing in the SDK calls it when a session connects: call it yourself, such as from a tool the session calls.
   * Each call sends the whole buffer again.
   *
   * @param sessionId - The session to replay events to
   * @returns How many the session was sent: none when it is not connected, cannot take the channel, or its
   *   credentials have expired; a notification whose audience leaves out the session's caller is not sent
   */
  replayBufferedEvents(sessionId: string): number {
    if (!this.replayEnabled || this._replayBuffer.length === 0 || !this._channelNotificationService) {
      return 0;
    }

    let count = 0;
    for (const { content, meta, audience } of this._replayBuffer) {
      const replayMeta = { ...meta, replayed: 'true' };
      if (this._channelNotificationService.sendToSession(sessionId, content, replayMeta, audience)) count++;
    }

    return count;
  }

  /**
   * Clear the replay buffer.
   */
  clearReplayBuffer(): void {
    this._replayBuffer = [];
  }

  /**
   * Handle an incoming event from the channel's source.
   * Creates a context, transforms the payload, and pushes the notification.
   *
   * @param payload - The raw event payload from the source
   * @param targetSessionId - If set, deliver notification ONLY to this session
   *   (prevents session-scoped data from leaking to other sessions)
   * @returns The notification that was sent (or null if transform failed)
   */
  async handleEvent(payload: unknown, targetSessionId?: string): Promise<ChannelNotification | null> {
    return this.handle(payload, targetSessionId, async (work) => work());
  }

  /**
   * {@link handleEvent} for an event that running code raises and does not wait for, such as an app event a tool emits:
   * it is handled in the request it is raised in, as that is now. Where requests take turns, it takes one after that
   * request: work that goes on beside a request in its turn overlaps with it, which fails the call.
   */
  async handleRaisedEvent(payload: unknown, targetSessionId?: string): Promise<ChannelNotification | null> {
    return this.handle(payload, targetSessionId, captureRequest().start);
  }

  private async handle(
    payload: unknown,
    targetSessionId: string | undefined,
    start: RequestEntry['start'],
  ): Promise<ChannelNotification | null> {
    try {
      const request = this.eventRequest();
      return await start(async () => {
        const notification = await this.runInEventContext(request, (event) =>
          (this._serviceContext ?? this.create({}, event)).onEvent(payload),
        );
        if (notification) {
          await this.pushNotification(notification.content, notification.meta, targetSessionId, notification.audience);
        }
        return notification;
      });
    } catch (err) {
      const logger = this._providers.get(FrontMcpLogger);
      logger.error(`Channel "${this.name}" failed to handle event`, { error: err });
      return null;
    }
  }

  /**
   * The request context `onEvent()` has for an event raised now, so `this.context`, `this.fetch()` (trace headers),
   * `this.auth` and `this.callTool()` work there. An event raised inside a request (an app event a tool
   * emits, a job's completion) keeps that request's session, auth and trace, as its tool calls already
   * did; any other event (a webhook, a service connector, a file watcher, one raised in shared work) gets a fresh
   * anonymous context, shared by every tool it calls. A registry without the context storage (a bare test registry) has
   * none.
   */
  private eventRequest(): EventRequest | undefined {
    let storage: FrontMcpContextStorage;
    try {
      storage = this._providers.get(FrontMcpContextStorage);
    } catch {
      return undefined;
    }
    const raising = storage.getStore();
    const context =
      raising && !raising.bindingsOnly
        ? detachedRunContext(raising)
        : storage.createContext({
            sessionId: `anon:${randomUUID()}`,
            scopeId: this.scope.id,
            platformEnv: raising?.platformEnv,
          });
    return { storage, context };
  }

  private async runInEventContext<T>(
    request: EventRequest | undefined,
    fn: (event?: FrontMcpContext) => Promise<T>,
  ): Promise<T> {
    if (!request) return fn();
    const { storage, context } = request;
    return storage.runWithContext(context, () => this._eventContext.run(context, () => fn(context)));
  }

  /**
   * Handle a reply from Claude Code (for two-way channels).
   *
   * @throws What `onReply()` throws, so the `channel-reply` tool reports the failure to the caller.
   */
  async handleReply(reply: string, meta?: Record<string, string>): Promise<void> {
    if (!this.twoWay) {
      return;
    }
    try {
      const ctx = this._serviceContext ?? this.create({});
      await ctx.onReply(reply, meta);
    } catch (err) {
      const logger = this._providers.get(FrontMcpLogger);
      const error = err instanceof Error ? stackForLog(err.stack) : errorTextForLog(String(err));
      logger.error(`Channel "${this.name}" failed to handle reply`, { error });
      throw err;
    }
  }
}

/**
 * The providers of a channel's contexts: the channel's own, with `FRONTMCP_CONTEXT` resolved to the
 * request context of the event the channel context was made for. One made for no event, such as that of a
 * service connection, has the context of the event being handled, while `onEvent()` runs.
 */
class ChannelProviders extends FlowContextProviders {
  constructor(
    base: ProviderRegistry,
    private readonly eventContext: () => FrontMcpContext | undefined,
  ) {
    super(base, new Map());
  }

  override get<T>(token: Token<T>): T {
    if (token === FRONTMCP_CONTEXT) {
      const context = this.eventContext();
      if (context) return context as T;
    }
    return super.get(token);
  }
}

/**
 * Minimal ChannelContext implementation for function-based channels.
 */
class FunctionChannelContext extends ChannelContext {
  private readonly handler: (
    payload: unknown,
    ctx?: ChannelContext,
  ) => ChannelNotification | Promise<ChannelNotification>;

  constructor(
    args: ChannelCtorArgs,
    handler: (payload: unknown, ctx?: ChannelContext) => ChannelNotification | Promise<ChannelNotification>,
  ) {
    super(args);
    this.handler = handler;
  }

  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return this.handler(payload, this);
  }
}
