/**
 * Ends a session on every instance sharing its session store (#1446).
 *
 * Outside distributed mode several instances may hold one session in memory, each having recreated it
 * from the Redis session store they share (#713). A DELETE that lands on one of them ended the session
 * there and in the store, and the others found out only on their next request for it, so their calls in
 * flight for the session ran on after the DELETE answered.
 *
 * Every instance with a Redis session store listens on one channel of that Redis. A DELETE publishes
 * `end-session` there; each other instance closes its transports for the session, which stops the
 * session's calls in flight, and answers `session-ended`. The DELETE answers once every other instance
 * listening on the channel has answered, or, after a bounded wait, with a retryable 503.
 *
 * Every message is signed with a key derived from the session secret; an unsigned or altered one is dropped, and so is
 * one that was already read.
 */

import { randomUUID } from '@frontmcp/utils';

import { SessionEndUnconfirmedError } from '../errors/transport.errors';
import { channelKeyId, signChannelMessage, SignedChannelReader } from './channel-signature';

/** Pub/sub on the Redis of the session store the instances share (`RedisSessionStore`). */
export interface SessionEndPubSub {
  /** Publish on a channel; resolves how many connections listen on it, on every node of a cluster. */
  publish(channel: string, message: string): Promise<number>;
  /** Listen on a channel; resolves once subscribed, with a function that stops listening. */
  subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>>;
}

/** Whether a session store can carry the channel (a Redis one can; SQLite and Upstash cannot). */
export function isSessionEndPubSub(store: unknown): store is SessionEndPubSub {
  const candidate = store as Partial<SessionEndPubSub> | undefined;
  return typeof candidate?.publish === 'function' && typeof candidate.subscribe === 'function';
}

/** The channel, named under the session store's key prefix and followed by `:<channelKeyId(signingKey)>`. */
export const SESSION_END_CHANNEL = 'session-end';

/** How long a DELETE waits to ask the other instances and hear them answer. */
export const SESSION_END_CONFIRM_TIMEOUT_MS = 5_000;
/** `Retry-After` of a DELETE whose end is unconfirmed outside distributed mode. */
export const SESSION_END_RETRY_AFTER_SECONDS = 5;

type SessionEndMessage =
  | { kind: 'end-session'; requestId: string; sessionId: string; instanceId: string }
  | { kind: 'session-ended'; requestId: string; sessionId: string; instanceId: string; held: boolean };

interface SessionEndLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SessionEndChannelOptions {
  pubsub: SessionEndPubSub;
  /** Close this instance's transports for a session, which stops its calls in flight; resolves whether it held one. */
  endLocal(sessionId: string): Promise<boolean>;
  logger: SessionEndLogger;
  /** The key the instances sign and verify the channel's messages with (`deriveChannelKey('session-end')`). */
  signingKey: Uint8Array;
  /** How long a DELETE waits to ask the other instances and hear them answer. @default 5000 */
  confirmTimeoutMs?: number;
  /** `Retry-After` of a DELETE they did not all answer in time. @default 5 */
  retryAfterSeconds?: number;
}

interface PendingEnd {
  answered: Set<string>;
  onAnswer(): void;
}

function sessionEndMessageOf(message: object | undefined): SessionEndMessage | undefined {
  const candidate = message as Partial<SessionEndMessage> | undefined;
  if (
    !candidate ||
    typeof candidate.requestId !== 'string' ||
    typeof candidate.sessionId !== 'string' ||
    typeof candidate.instanceId !== 'string'
  ) {
    return undefined;
  }
  return candidate as SessionEndMessage;
}

export class SessionEndChannel {
  private ownInstanceId?: string;

  /** This process, as the channel's messages name it (several may run on one machine); made on first use. */
  get instanceId(): string {
    return (this.ownInstanceId ??= randomUUID());
  }

  private readonly confirmTimeoutMs: number;
  private readonly retryAfterSeconds: number;
  private readonly pending = new Map<string, PendingEnd>();
  /** Instances of one deployment share it; another session secret on the same Redis is another channel. */
  private readonly channel: string;
  private readonly reader: SignedChannelReader;
  private stopListening?: () => Promise<void>;
  private closed = false;

  constructor(private readonly options: SessionEndChannelOptions) {
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? SESSION_END_CONFIRM_TIMEOUT_MS;
    this.retryAfterSeconds = options.retryAfterSeconds ?? SESSION_END_RETRY_AFTER_SECONDS;
    this.channel = `${SESSION_END_CHANNEL}:${channelKeyId(options.signingKey)}`;
    this.reader = new SignedChannelReader(this.channel, options.logger);
  }

  /** Whether this instance listens on the channel: only then can it hear the others answer. */
  get listening(): boolean {
    return this.stopListening !== undefined && !this.closed;
  }

  /** Listen on the channel. */
  async start(): Promise<void> {
    const stop = await this.options.pubsub.subscribe(this.channel, (raw) => this.onMessage(raw));
    if (this.closed) {
      await stop();
      return;
    }
    this.stopListening = stop;
  }

  /** Stop listening; DELETEs waiting for answers stop waiting at their deadline. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const stop = this.stopListening;
    this.stopListening = undefined;
    await stop?.();
  }

  /**
   * Ask every other instance listening on the channel to close the session, and resolve once each one
   * answered that it did (or held none). Does nothing while this instance does not listen.
   *
   * @throws SessionEndUnconfirmedError when the request was not published, or some did not answer, within the bounded wait.
   */
  async endElsewhere(sessionId: string): Promise<void> {
    if (!this.listening) return;
    const requestId = randomUUID();
    const answered = new Set<string>();
    let onAnswer = (): void => undefined;
    this.pending.set(requestId, { answered, onAnswer: () => onAnswer() });
    // One deadline for publishing, counting the listeners and their answers; a late publish result is ignored
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timed-out'>((resolve) => {
      timer = setTimeout(() => resolve('timed-out'), this.confirmTimeoutMs);
    });
    try {
      const message: SessionEndMessage = { kind: 'end-session', requestId, sessionId, instanceId: this.instanceId };
      const listeners = await Promise.race([this.publishRequest(sessionId, this.signed(message)), deadline]);
      if (listeners === 'timed-out') {
        this.options.logger.warn('[TransportService] Could not ask the other instances to close the session in time', {
          sessionId: sessionId.slice(0, 20),
        });
        throw new SessionEndUnconfirmedError(
          'the instances sharing the session store',
          this.retryAfterSeconds,
          `the request to close the session was not published, or its listeners not all counted, within ${this.confirmTimeoutMs}ms`,
          'uncounted',
        );
      }
      // This instance listens too, and does not answer itself
      const others = listeners - 1;
      if (others <= 0) return;

      const allAnswered = await Promise.race([
        new Promise<boolean>((resolve) => {
          onAnswer = () => {
            if (answered.size >= others) resolve(true);
          };
          // Answers that came while the publish was counting the listeners
          onAnswer();
        }),
        deadline.then(() => false),
      ]);
      if (allAnswered) return;

      this.options.logger.warn(
        '[TransportService] Instances holding the session did not confirm in time that they closed it',
        {
          sessionId: sessionId.slice(0, 20),
          unanswered: others - answered.size,
          listening: others,
        },
      );
      throw new SessionEndUnconfirmedError(
        `${others - answered.size} of ${others} other instances`,
        this.retryAfterSeconds,
        `not every instance sharing the session store confirmed within ${this.confirmTimeoutMs}ms that it closed the session`,
        'timed-out',
      );
    } finally {
      clearTimeout(timer);
      this.pending.delete(requestId);
    }
  }

  /** Publish the request; one that fails, or whose listeners cannot all be counted, leaves the end unconfirmed. */
  private async publishRequest(sessionId: string, message: string): Promise<number> {
    try {
      return await this.options.pubsub.publish(this.channel, message);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.logger.warn('[TransportService] Could not ask the other instances to close the session', {
        sessionId: sessionId.slice(0, 20),
        error: reason,
      });
      throw new SessionEndUnconfirmedError(
        'the instances sharing the session store',
        this.retryAfterSeconds,
        `the request to close the session was not published, or its listeners not all counted: ${reason}`,
        'uncounted',
      );
    }
  }

  private signed(message: SessionEndMessage): string {
    return signChannelMessage(this.options.signingKey, this.channel, message);
  }

  private onMessage(raw: string): void {
    const message = sessionEndMessageOf(this.reader.accept(this.options.signingKey, raw));
    if (!message || message.instanceId === this.instanceId) return;
    if (message.kind === 'end-session') {
      void this.endHere(message.requestId, message.sessionId);
      return;
    }
    if (message.kind === 'session-ended') {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      pending.answered.add(message.instanceId);
      pending.onAnswer();
    }
  }

  /** Close the session here, then answer: an instance that could not close it does not answer. */
  private async endHere(requestId: string, sessionId: string): Promise<void> {
    let held: boolean;
    try {
      held = await this.options.endLocal(sessionId);
    } catch (error) {
      this.options.logger.warn('[TransportService] Failed to close a session deleted through another instance', {
        sessionId: sessionId.slice(0, 20),
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (held) {
      this.options.logger.info('[TransportService] Closed a session deleted through another instance', {
        sessionId: sessionId.slice(0, 20),
      });
    }
    const answer: SessionEndMessage = {
      kind: 'session-ended',
      requestId,
      sessionId,
      instanceId: this.instanceId,
      held,
    };
    try {
      await this.options.pubsub.publish(this.channel, this.signed(answer));
    } catch (error) {
      this.options.logger.warn(
        '[TransportService] Failed to confirm the end of a session to the instance deleting it',
        {
          sessionId: sessionId.slice(0, 20),
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}
