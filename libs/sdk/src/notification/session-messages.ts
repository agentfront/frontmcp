/**
 * Messages for the client of a session whose connection another place has. On a Cloudflare Worker a background run has a
 * Durable Object of its own, and so has each session: the run's hands over what it tells the client, and the session's
 * writes it on the stream the client has open. Nothing keeps a message for a client without one.
 *
 * Each batch is signed for its one session, as that object takes the requests of clients too.
 */
import { type LoggingLevel, type TaskStatus } from '@frontmcp/protocol';
import { sha256Hex } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../common';
import { outlasts } from '../provider/provider.lifecycle';
import { isTerminal } from '../task/task.types';
import { deriveChannelKey, signChannelMessage, SignedChannelReader } from '../transport/channel-signature';
import { isHostedSessionId } from '../transport/hosted-session';

/** Reaches the place that has the connection of a session's client. */
export interface SessionMessageHost {
  /** Resolves once that place has the signed `messages`, whether a stream is open there or not. */
  send(sessionId: string, messages: string): Promise<void>;
}

export type SessionMessage =
  | { kind: 'log'; level: LoggingLevel; logger?: string; data: unknown }
  | { kind: 'status' | 'progress'; params: Record<string, unknown> };

/**
 * What waits for a session goes out together, this often at most: each time is a request that is billed. What is left
 * when the run ends does not wait: that would save no request, and keep the run's Durable Object longer.
 */
const SEND_INTERVAL_MS = 1_000;
/** How many messages of a session wait at most; past that the oldest log lines give way. */
const MAX_WAITING = 100;
/** The longest message that is handed over, in characters. */
const MAX_MESSAGE_LENGTH = 64 * 1024;
/** How long the end of a run waits for the last messages to arrive. */
const SETTLE_WITHIN_MS = 5_000;

const channelOf = (sessionId: string) => `frontmcp:session-messages:${sha256Hex(sessionId)}`;
const signingKey = () => deriveChannelKey('session-messages');

/** Whether `next` says what `earlier` said, only later: the client needs no more than the last of them. */
function replaces(next: SessionMessage, earlier: SessionMessage): boolean {
  if (next.kind !== 'progress' || earlier.kind !== 'progress') return false;
  return next.params['progressToken'] === earlier.params['progressToken'];
}

/** The side of the run, given to the server that is built for it (`createForGraph`). It has one session to tell. */
export class SessionMessageSender {
  private sessionId?: string;
  private logger?: Pick<FrontMcpLogger, 'warn'>;
  private waiting: SessionMessage[] = [];
  /** Whether the session was told how the run ended: a client hears nothing of a task after that. */
  private hasEnded = false;
  private lastSentAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private sending?: Promise<void>;

  constructor(private readonly host: SessionMessageHost) {}

  /** Take messages for the session that owns the run, and for no other one its code may name. */
  startFor(sessionId: string, logger: Pick<FrontMcpLogger, 'warn'>): void {
    this.sessionId = isHostedSessionId(sessionId) ? sessionId : undefined;
    this.logger = logger;
  }

  /** Takes a message for a session; false for one that is not the run's. */
  send(sessionId: string, message: SessionMessage): boolean {
    if (this.sessionId === undefined || sessionId !== this.sessionId) return false;
    if (this.hasEnded) return true;
    const copy = copyOf(message);
    if (!copy) {
      this.logger?.warn(`A ${message.kind} message of a background run is not passed on: it is too long, or no JSON`);
      return true;
    }
    this.waiting = [...this.waiting.filter((earlier) => !replaces(copy, earlier)), copy];
    const firstLog = this.waiting.findIndex(({ kind }) => kind === 'log');
    if (this.waiting.length > MAX_WAITING) this.waiting.splice(Math.max(firstLog, 0), 1);
    this.hasEnded = copy.kind === 'status' && isTerminal(copy.params['status'] as TaskStatus);
    this.sendInTime(sessionId);
    return true;
  }

  /** Drop what waits and take nothing more: somebody else ended the run, and told the session so. */
  endAtOnce(): void {
    this.hasEnded = true;
    this.waiting = [];
  }

  /** Sends what still waits, and resolves once it arrived, or after a while: a run does not hang on its messages. */
  async settled(): Promise<void> {
    const { sessionId } = this;
    if (sessionId === undefined) return;
    this.sessionId = undefined;
    const sendRest = async () => {
      await this.sending;
      await this.sendNow(sessionId);
    };
    if (await outlasts(sendRest, SETTLE_WITHIN_MS)) {
      this.logger?.warn('The last messages of a background run did not reach its session in time');
    }
  }

  private sendInTime(sessionId: string): void {
    if (this.timer || this.sending) return;
    const waitMs = Math.max(0, this.lastSentAt + SEND_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => void this.sendNow(sessionId), waitMs);
  }

  private async sendNow(sessionId: string): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const messages = this.waiting.splice(0);
    if (messages.length === 0) return;
    this.lastSentAt = Date.now();
    this.sending = this.handOver(sessionId, messages).catch((error: unknown) =>
      this.logger?.warn(`Messages of a background run were not passed on: ${String(error)}`),
    );
    await this.sending;
    this.sending = undefined;
    if (this.waiting.length > 0) this.sendInTime(sessionId);
  }

  private async handOver(sessionId: string, messages: SessionMessage[]): Promise<void> {
    await this.host.send(sessionId, signChannelMessage(signingKey(), channelOf(sessionId), { messages }));
  }
}

/** The side of the session, whose server writes what it reads (`scope.notifications.writeSessionMessages()`). */
export class SessionMessageReader {
  private readonly signed: SignedChannelReader;

  constructor(sessionId: string, logger?: Pick<FrontMcpLogger, 'warn'>) {
    this.signed = new SignedChannelReader(channelOf(sessionId), logger);
  }

  /** The messages of a batch that this deployment signed for this session within the last minute, read once. */
  read(batch: string): SessionMessage[] {
    const { messages } = (this.signed.accept(signingKey(), batch) ?? {}) as { messages?: SessionMessage[] };
    return Array.isArray(messages) ? messages : [];
  }
}

/** The message as it is now, whatever its sender does with it later; undefined for one that is not passed on. */
function copyOf(message: SessionMessage): SessionMessage | undefined {
  try {
    const text = JSON.stringify(message);
    return text.length > MAX_MESSAGE_LENGTH ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
