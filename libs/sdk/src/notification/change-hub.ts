/**
 * Changes that streams open in other places of a server hear of. On a Cloudflare Worker each stream is open in an
 * isolate or a Durable Object of its own: what changes in one of them goes to a hub, and from there to each stream.
 *
 * A change says what happened, and nothing of who may know. That is decided where the stream is open, by the checks of
 * its own caller, and nothing that arrives there is handed on. The hub keeps nothing for a stream that is not open.
 */
import { isSessionSecretConfigured, SessionSecretRequiredError } from '@frontmcp/auth/schemas';
import type { EventOccurrence } from '@frontmcp/protocol';
import { isProduction, randomUUID, sha256Hex } from '@frontmcp/utils';

import { type EventAudience, type FrontMcpLogger } from '../common';
import { keepRequestAlive } from '../context/frontmcp-context-storage';
import { outlasts } from '../provider/provider.lifecycle';
import { deriveChannelKey, signChannelMessage, SignedChannelReader } from '../transport/channel-signature';

/** Reaches the hub of a server. The host of the server provides it. */
export interface ChangeHubHost {
  /** Throws, naming the setting, when there is no hub. */
  assertReady(): void;
  /** Resolves once the hub named `hub` has the signed `change`. */
  publish(hub: string, change: string): Promise<void>;
  /**
   * Calls `receive` with each signed change that the hub gets, until it is stopped, and `missed` when it is connected
   * again: what changed meanwhile did not arrive.
   */
  listen(hub: string, share: ListenerShare, receive: (change: string) => void, missed: () => void): ChangeListener;
}

/** Whose stream listens. The hub counts for all places, so that no caller takes the connections of the others. */
export interface ListenerShare {
  holder: string;
  /** How many connections the holder may have at a time. */
  max: number;
}

export interface ChangeListener {
  /**
   * Resolves to true once changes arrive, and also when the hub is not reached: the listener then goes on trying.
   * False when its holder has as many connections as it may: then it hears nothing.
   */
  readonly connected: Promise<boolean>;
  readonly stop: () => void;
}

/** An event as it was published, with what decides who may receive it. */
export interface PublishedEvent {
  occurrence: EventOccurrence;
  audience?: EventAudience;
  subscriptionId?: string;
}

export type SharedChange =
  /** The content of a resource changed. */
  | { kind: 'resource'; uri: string }
  /** The list of resources changed. */
  | { kind: 'resource-list' }
  | { kind: 'event'; event: PublishedEvent };

/** What goes over the hub at once. */
interface SharedChanges {
  changes: SharedChange[];
  /** The build of the server that they come from. */
  origin: string;
}

/** What tells one change from another: a resource that changes twice in one go is told once, and each event is. */
function keyOf(change: SharedChange): string | SharedChange {
  if (change.kind === 'event') return change;
  return change.kind === 'resource' ? `resource ${change.uri}` : change.kind;
}

/** How long a stream waits for the hub before it opens without it. */
const CONNECT_WITHIN_MS = 2_000;
/** How long work without a request waits for the hub to take its last changes. */
const SETTLE_WITHIN_MS = 5_000;
/** How often a server says at most that it dropped changes, or that the hub refused streams. */
const WARNING_EVERY_MS = 60_000;

/** Counts something that may happen often, and has it said once in a while. */
class CountedWarning {
  private count = 0;
  private warnedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly warn: (count: number) => void) {}

  add(): void {
    this.count += 1;
    const now = Date.now();
    if (now - this.warnedAt < WARNING_EVERY_MS) return;
    this.warnedAt = now;
    this.warn(this.count);
    this.count = 0;
  }
}

/** The hub as one build of a server uses it. */
export class ChangeHub {
  private readonly origin: string;
  private readonly name: string;
  private readonly channel: string;
  /** What the code that runs now announced so far. */
  private readonly announced = new Map<string | SharedChange, SharedChange>();
  private handingOver?: Promise<void>;
  /** What is on its way to the hub, and no request keeps alive. */
  private readonly underway = new Set<Promise<void>>();
  private readonly dropped = new CountedWarning((count) =>
    this.logger.warn(
      `Dropped ${count} message(s) from the hub that this server did not sign, or that came too late. Every isolate ` +
        'of the Worker needs the same MCP_SESSION_SECRET',
    ),
  );
  private readonly refused = new CountedWarning((count) =>
    this.logger.warn(
      `The hub refused ${count} stream(s) whose caller has as many open as it may. The stream of a session stays ` +
        'open, and hears only of its own session until another one ends',
    ),
  );

  constructor(
    private readonly host: ChangeHubHost,
    server: { name: string; scopeId: string },
    private readonly logger: Pick<FrontMcpLogger, 'warn'>,
  ) {
    host.assertReady();
    if (isProduction() && !isSessionSecretConfigured()) {
      throw new SessionSecretRequiredError(
        '`notifications`, which signs what the isolates tell each other: set MCP_SESSION_SECRET (openssl rand -hex 32)',
      );
    }
    this.origin = randomUUID();
    this.name = JSON.stringify([server.name, server.scopeId]);
    this.channel = `frontmcp:changes:${sha256Hex(this.name)}`;
  }

  /**
   * Tell the streams in other places. What is announced in one go is one message, with each change once. Resolves once
   * the hub has it; a failure is logged, and ends nothing.
   */
  publish(change: SharedChange): Promise<void> {
    this.announced.set(keyOf(change), change);
    if (!this.handingOver) {
      const handingOver = this.handOver().finally(() => this.underway.delete(handingOver));
      this.handingOver = handingOver;
    }
    if (!keepRequestAlive(this.handingOver)) this.underway.add(this.handingOver);
    return this.handingOver;
  }

  /** Resolves once the hub has what work without a request announced so far, or after a while. Never fails. */
  async settled(): Promise<void> {
    const underway = [...this.underway];
    await outlasts(() => Promise.allSettled(underway), SETTLE_WITHIN_MS);
    // Waited for once: on a Worker, what a request that ended left on its way never settles
    for (const handingOver of underway) this.underway.delete(handingOver);
  }

  private async handOver(): Promise<void> {
    // Goes on once the code that announces lets go: never in the turn of another request
    await Promise.resolve();
    const message: SharedChanges = { changes: [...this.announced.values()], origin: this.origin };
    this.announced.clear();
    this.handingOver = undefined;
    try {
      await this.host.publish(this.name, signChannelMessage(this.key(), this.channel, message));
    } catch (error) {
      this.logger.warn(`Changes were not passed on to other streams: ${String(error)}`);
    }
  }

  /**
   * Hear what is published. A stream listens for itself: a Worker may not write on the stream of one request in the
   * course of another one.
   *
   * @param receive - Gets each change once; `isOwn` for one that this build published
   * @param missed - Called when changes may have passed by since `connected` resolved
   */
  listen(
    share: ListenerShare,
    receive: (change: SharedChange, isOwn: boolean) => void,
    missed: () => void = () => undefined,
  ): ChangeListener {
    const reader = new SignedChannelReader(this.channel);
    const holder = sha256Hex(share.holder);
    const accept = (raw: string) => {
      const message = reader.accept(this.key(), raw) as SharedChanges | undefined;
      if (!message) return this.dropped.add();
      for (const change of message.changes) receive(change, message.origin === this.origin);
    };
    const { connected, stop } = this.host.listen(this.name, { ...share, holder }, accept, missed);
    let isLate = false;
    void connected.then((isTaken) => {
      if (!isTaken) this.refused.add();
      else if (isLate) missed();
    });
    const inTime = outlasts(() => connected, CONNECT_WITHIN_MS).then((isTooSlow) => {
      isLate = isTooSlow;
      return isTooSlow || connected;
    });
    return { connected: inTime, stop };
  }

  private key(): Uint8Array {
    return deriveChannelKey('changes');
  }
}
