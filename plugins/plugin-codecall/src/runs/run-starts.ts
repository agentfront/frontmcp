import { ResultHandleStore, type ResultOwner } from '@frontmcp/plugin-result-handles';
import { randomUUID, StorageNotSupportedError, type NamespacedStorage } from '@frontmcp/utils';

import type { ReachedTool } from '../tools/allowed-tools';
import type { CarriedRunContinuation } from './run-record.types';
import {
  admitsEntry,
  countForOwner,
  hasRoomFor,
  sealedHandleOf,
  storeFullError,
  storeKeyOf,
  uncountForOwner,
} from './stored-keys';

/** How long an answer to a question about a run counts, at least: longer when the request it came with lives longer. */
export const ANSWER_COUNTS_MS = 24 * 60 * 60 * 1000;

/** A claim outlives the answers it counts for by this much, for instances whose clocks differ. */
const CLOCK_MARGIN_SECONDS = 60 * 60;

/** What counts against `runs.maxRecordsPerOwner` beside the records of runs. */
const KEPT_ANSWERS = { what: 'requests with kept answers', windowSeconds: ANSWER_COUNTS_MS / 1000 };

/** What the place of a request that keeps answers holds (see {@link RunStarts.holdPlace}): it is not given up. */
const KEEPS = 'keeps';

/** One round of a run, as the client's retry carries it: an id of its own, and until when it starts the run (epoch ms). */
export interface RunRound {
  runId: string;
  round: string;
  until: number;
}

/** How a call of a request ended that is not to run again: neither member when it failed, or its answer was not kept. */
export interface KeptOutcome {
  /** What it answered, */
  answer?: unknown;
  /** and the tools whose results that may hold. */
  tools?: ReachedTool[];
  /** What it waits for the client in, when it stopped for the client after its request was answered. */
  next?: CarriedRunContinuation;
}

/**
 * The rounds of runs that clients' retries started (protocol 2026-07-28), in the storage that counts approvals: one key
 * per round. A retry carries its run and brings the person's answers to that run's approvals, so each round starts once:
 * the same retry sent again starts another run, whose approvals are asked for anew. What a run a person approved
 * answered is kept beside them, for a later round of the same request.
 */
export class RunStarts {
  private readonly answers: ResultHandleStore;
  private readonly key = storeKeyOf();

  /** @param maxEntries - The entries a memory storage holds at most, past which nothing new is kept; 0 for no limit. */
  constructor(
    private readonly storage: NamespacedStorage,
    private readonly maxEntries = 0,
  ) {
    this.answers = new ResultHandleStore(storage, ANSWER_COUNTS_MS / 1000);
  }

  /** Whether this request is the one that starts the round, before the round's answers stop counting. */
  async claim({ runId, round, until }: RunRound): Promise<boolean> {
    if (!(until > Date.now())) return false;
    const key = startKeyOf(runId, round);
    if (!(await admitsEntry(this.storage, this.maxEntries, key))) throw storeFullError();
    const claimant = randomUUID();
    const ttlSeconds = secondsUntil(until) + CLOCK_MARGIN_SECONDS;
    await this.storage.set(key, claimant, { ttlSeconds, ifNotExists: true });
    try {
      return (await this.storage.get(key)) === claimant;
    } catch (error: unknown) {
      await this.storage.deleteIfEquals(key, claimant).catch(() => undefined);
      throw error;
    }
  }

  /** Gives back a round, for the request that claimed it and did not use it. */
  async giveBack({ runId, round }: RunRound): Promise<void> {
    await this.storage.delete(startKeyOf(runId, round));
  }

  /** Whether {@link keepOutcome} is to keep one more: not in a memory storage that is full. */
  hasRoom(): boolean {
    return hasRoomFor(this.storage, this.maxEntries);
  }

  /**
   * Holds one of the owner's `limit` places for the request `request`, which waits for the client or, with `keeps`, has
   * an answer kept: until `until` (epoch ms), or until it is given up. A request has one place, however often it asks
   * for it. False when no place is left.
   */
  async holdPlace(
    request: string,
    owner: ResultOwner,
    { limit, until, keeps = false }: { limit: number; until: number; keeps?: boolean },
  ): Promise<boolean> {
    const key = placeKeyOf(request);
    const options = { ttlSeconds: secondsUntil(until) };
    const held = await this.storage.get(key);
    if (held !== null && (await this.storage.setIfEquals(key, held, keeps ? KEEPS : held, options))) return true;
    if (!this.hasRoom()) return false;
    let counted: string;
    try {
      counted = await countForOwner(this.storage, owner, { ...KEPT_ANSWERS, limit });
    } catch (error: unknown) {
      if (error instanceof RangeError) return false;
      throw error;
    }
    await this.storage.set(key, keeps ? KEEPS : counted, options);
    return true;
  }

  /** Gives up the place of a request that is over, unless an answer of it is kept. */
  async giveUpPlace(request: string, owner: ResultOwner): Promise<void> {
    const key = placeKeyOf(request);
    const held = await this.storage.get(key);
    if (held === null || held === KEEPS || !(await this.storage.deleteIfEquals(key, held))) return;
    await uncountForOwner(this.storage, owner, { ...KEPT_ANSWERS, limit: 0 }, held);
  }

  /** Keeps under `id` how a call of a request ended, encrypted for its owner, until `until` (epoch ms). */
  async keepOutcome(id: string, owner: ResultOwner, outcome: KeptOutcome, until: number): Promise<void> {
    await this.answers.save(this.handleOf(id), outcome, owner, secondsUntil(until));
  }

  /** What {@link keepOutcome} kept under the same id for the same owner. */
  async outcomeOf(id: string, owner: ResultOwner): Promise<KeptOutcome | undefined> {
    const kept = await this.answers.read(this.handleOf(id), owner);
    return kept && (kept.value as KeptOutcome);
  }

  private handleOf(id: string): string {
    return sealedHandleOf(this.key, 'answer', id);
  }
}

/** Whether `error` says that the storage has no conditional writes (Cloudflare KV), so it can claim nothing. */
export function cannotClaim(error: unknown): boolean {
  return error instanceof StorageNotSupportedError;
}

function secondsUntil(epochMs: number): number {
  return Math.max(1, Math.ceil((epochMs - Date.now()) / 1000));
}

/** A `.` keeps the key apart from every budget's keys, whose names have none. */
function startKeyOf(runId: string, round: string): string {
  return `run.start:${runId}:${round}`;
}

function placeKeyOf(request: string): string {
  return `request.place:${request}`;
}
