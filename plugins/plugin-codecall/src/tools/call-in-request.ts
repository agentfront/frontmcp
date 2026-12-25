import { resultOwnerOf, type ResultOwner } from '@frontmcp/plugin-result-handles';
import {
  failureOf,
  getInputScope,
  isInterimSignal,
  passesThroughCallTool,
  type FrontMcpLogger,
  type ToolContext,
} from '@frontmcp/sdk';
import { canonicalJson, randomUUID } from '@frontmcp/utils';

import { CodeCallBudgetStoreToken } from '../budgets/budget-store';
import CodeCallConfig from '../providers/code-call.config';
import { CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import {
  CARRIES_RUNS,
  carryingExchangeOf,
  carryRun,
  continuationNameOf,
  continuationOf,
  requestRunsOf,
  runScopeOf,
  type CarryingExchange,
} from '../runs/run-continuation';
import { jsonBytes } from '../runs/run-journal';
import type { CodeCallRunCaller } from '../runs/run-record.store';
import type { CarriedRunContinuation } from '../runs/run-record.types';
import { ANSWER_COUNTS_MS, cannotClaim, type KeptOutcome, type RunRound, type RunStarts } from '../runs/run-starts';
import { storeFullError } from '../runs/stored-keys';
import { requestCancelledError } from '../utils/request-cancelled';
import type { ReachedTool } from './allowed-tools';
import {
  approvalStorageUnsupportedError,
  requestAnsweredError,
  runAlreadyEndedError,
  runLookupFailedError,
  runStillRunningError,
} from './paused-runs';

/** The CodeCall tool a call is made of. */
export type CallingTool = CodeCallRunCaller & Pick<ToolContext, 'tryGet' | 'get' | 'signal'>;

/**
 * How long a round waits for the runs earlier ones left at work: as long as an answer waits for the calls beside it.
 */
const WAITS_FOR_RUNS_MS = 30_000;

/** How often it looks whether they ended. */
const LOOKS_EVERY_MS = 250;

const waitLimits = new WeakMap<object, Promise<void>>();

/** Resolves {@link WAITS_FOR_RUNS_MS} after a call of the request of `exchange` first waited for a run. */
function waitLimitOf(exchange: CarryingExchange): Promise<void> {
  let limit = waitLimits.get(exchange);
  if (!limit) {
    limit = new Promise((resolve) => {
      const timer: unknown = setTimeout(resolve, WAITS_FOR_RUNS_MS);
      (timer as { unref?(): void }).unref?.();
    });
    waitLimits.set(exchange, limit);
  }
  return limit;
}

/** What the calls of a request that look for its place wait for: they do so one after the other, so it takes one. */
const placeSeeking = new WeakMap<object, Promise<unknown>>();

/**
 * Judges the tools a kept answer came from for the caller of this round: what the call answers instead, when the caller
 * may no longer call one of them.
 */
export type KeptAnswerJudge<T> = (tools: readonly ReachedTool[], runId: string) => Promise<T | undefined>;

/**
 * One call of a CodeCall tool, and what the client's retry of its request finds of it (protocol 2026-07-28, where the
 * retry makes every call of the request again). Approvals are asked for, and answered, under the id of the call's run.
 * What the request carries of the call is settled right before an answer that asks the client for something goes out:
 * the next round of a run that asked, the end of a run that is not to run again, or the round it came with.
 */
export class CallInRequest {
  /** The run of this call: a new one, until {@link start} finds the one the retry carries. */
  runId: string = randomUUID();
  /** What the next retry finds, once the call stopped; undefined for what this one came with. */
  next?: CarriedRunContinuation;
  /** Set once the run reached a tool or ended on its own: its round is used up. */
  used = false;
  /** Set once an answer of a person let the run go on: it runs once, so a later round gets what it answered. */
  approved = false;
  /** The call this round asks a person to approve, as `callKeyOf` names it: the next round finds it as {@link answered}. */
  asked?: string;

  /** What the client's retry carries of this call. */
  private carriedRun?: CarriedRunContinuation;
  /** Set once the round went back to the retry, so no call of the run is to reach a tool any more. */
  private gaveBack = false;
  /** Set once the run went on from its pause, which it does once. */
  private resumed = false;
  /** Set once the request was answered while the run was at work, and the run goes on for a later round to answer. */
  private wentOn = false;
  /** Set once a call of the run reached a tool that may have effects. */
  private hadEffects = false;
  /** The tools whose results the run's answer may hold. */
  private readonly reached = new Map<string, ReachedTool>();

  private readonly exchange?: CarryingExchange;
  /** Whether a tool of the server made this call, which makes it again in a later round of the request. */
  private readonly inOtherCall: boolean = false;
  private readonly name: string = '';
  /** Names how this round of the call ended, for the next one: a round that is late never answers for a later one. */
  private readonly outcome: string = randomUUID();
  private readonly owner: ResultOwner;
  private readonly starts?: RunStarts;
  private started = false;
  /** Set once the run ended or stopped: from then on it is settled what is kept of it, if anything. */
  private over = false;
  private claimed?: RunRound;
  /** Under way once the round goes back to the retry. */
  private givingBack?: Promise<void>;
  private keep?: () => Promise<void>;
  /** Keeps how the run ended, should its request turn out to be answered without it. */
  private keepIfLate?: () => Promise<unknown>;
  /** Whether an answer that asks the client for something went out while this call was still at work. */
  private late = false;
  private readonly abandonment = new AbortController();
  private stop: () => void = () => undefined;
  private readonly stopped = new Promise<void>((resolve) => (this.stop = resolve));

  constructor(
    private readonly tool: CallingTool,
    requestKey: string,
    private readonly logger?: FrontMcpLogger,
  ) {
    this.starts = (tool.tryGet(CodeCallApprovalLedgerToken) ?? tool.tryGet(CodeCallBudgetStoreToken))?.starts;
    this.owner = resultOwnerOf(tool);
    const exchange = carryingExchangeOf(tool.tryGetContext());
    if (!exchange?.carry) return;
    this.exchange = exchange;
    this.inOtherCall = getInputScope() !== undefined;
    this.name = continuationNameOf(exchange, requestKey);
    this.carriedRun = continuationOf(exchange.carried?.(this.name));
    if (exchange.beforeAsking?.((late) => this.settle(late)) === false) throw requestAnsweredError();
    if (this.inOtherCall && exchange.carried?.(CARRIES_RUNS) !== undefined) this.placeQueueOf(exchange);
  }

  /** What the client's retry carries of this call. */
  get carried(): CarriedRunContinuation | undefined {
    return this.carriedRun;
  }

  /** The call the round before asked a person to approve, when this one goes on with its run. */
  get answered(): string | undefined {
    return this.carriedRun?.runId === this.runId ? this.carriedRun.asked : undefined;
  }

  /**
   * Aborted once the request was answered without this call and the retry makes it again: its run is to end. Undefined
   * for a request that has no retry.
   */
  get abandoned(): AbortSignal | undefined {
    return this.exchange && this.abandonment.signal;
  }

  /**
   * Runs the call, or answers it with what it answered in an earlier round of the request, once `judge` finds that the
   * caller may still call every tool the answer came from. It runs beside no run an earlier round left at work: were
   * such a run not to end in time, the request sent again would find this call run already.
   */
  async serve<T>(run: () => Promise<T>, judge: KeptAnswerJudge<T>): Promise<T> {
    if (this.carried?.ended) {
      const { runId } = this.carried;
      const kept = await this.keptOutcome(this.carried);
      if (kept.next === undefined) {
        this.stop();
        return (await judge(kept.tools ?? [], runId)) ?? (kept.answer as T);
      }
      this.carriedRun = kept.next;
    }
    try {
      await this.untilRunsEnded();
      const answer = await run();
      await this.endOf(answer);
      return answer;
    } catch (error: unknown) {
      await this.stopFor(failureOf(error));
      throw error;
    } finally {
      this.stop();
    }
  }

  /**
   * Starts the run the client's retry carries, or a new one: without a carried run, when another request already started
   * this round of it, and when the answers that come with it stopped counting. So an answer lets one request through.
   * Without `review` and `budgets` no approval is asked for, and the carried run starts as often as it comes.
   */
  async start(): Promise<void> {
    const { runId, round, until } = this.carried ?? {};
    if (runId !== undefined && round !== undefined && until !== undefined) {
      const carried = { runId, round, until };
      if (!this.starts || (await this.claims(this.starts, carried))) this.runId = runId;
      if (this.starts && this.runId === runId) this.claimed = carried;
    }
    if (this.late) {
      await this.giveBack();
      throw requestAnsweredError();
    }
    this.started = true;
  }

  /**
   * Continues the run `runId` from its pause, which the store of runs lets one request do, with the results of `tools`
   * from its record. False once the request was answered without this call: the run is to stay paused.
   */
  resume(runId: string, tools: readonly ReachedTool[]): boolean {
    if (this.late) return false;
    this.runId = runId;
    this.started = true;
    this.resumed = true;
    this.approved = true;
    for (const tool of tools) this.addReached(tool);
    return true;
  }

  /**
   * Whether the client may be asked for something that this call then waits for. Once the answer lets the call go on, a
   * later round of the request can only get what it answered: so the request takes a place among those of its caller
   * that keep answers before anyone is asked. False when none is left, or a memory store is full. A request of the
   * client's own needs no later round.
   */
  async mayAsk(): Promise<boolean> {
    const { starts } = this;
    if (!starts || !this.inOtherCall) return true;
    try {
      return starts.hasRoom() && (await this.holdPlace(starts));
    } catch (error: unknown) {
      if (cannotClaim(error)) return true;
      this.warn('codecall: could not count a request that waits for the client', error);
      throw runLookupFailedError();
    }
  }

  /**
   * Refuses, before it runs, a call that answers of this request let go on while a memory store has no room for what it
   * answers. The request has its place (see {@link mayAsk}), so the same request sent again later goes on.
   */
  checkAnswerIsKept(): void {
    if (!this.starts || !this.carried || !this.inOtherCall || this.starts.hasRoom()) return;
    this.warn('codecall: could not keep what an approved call would answer', storeFullError());
    throw runLookupFailedError();
  }

  /** Marks that a call of the run reaches its tool, unless the run's round went back: then it must not. */
  reachesTool(tool: ReachedTool, hasEffects: boolean): boolean {
    if (this.gaveBack) return false;
    this.used = true;
    this.hadEffects ||= hasEffects;
    this.addReached(tool);
    return true;
  }

  /** Takes back what the run asked the client for, when it answers without waiting for it. */
  withdrawQuestions(): void {
    this.exchange?.withdraw?.(runScopeOf(this.runId));
  }

  /** Lets an answer that asks the client for something go out without this call: nothing of it is to be carried. */
  release(): void {
    this.stop();
  }

  private addReached(reached: ReachedTool): void {
    this.reached.set(canonicalJson(reached), reached);
  }

  private async claims(starts: RunStarts, round: RunRound): Promise<boolean> {
    try {
      return await starts.claim(round);
    } catch (error: unknown) {
      this.warn('codecall: could not claim the run a request carries', error);
      throw cannotClaim(error) ? approvalStorageUnsupportedError() : runLookupFailedError();
    }
  }

  /** Lets the same retry start the run again: for a call that ran nothing and asked the client for nothing. */
  private async giveBack(): Promise<void> {
    const { claimed } = this;
    if (!claimed && !this.late) return;
    this.gaveBack = true;
    this.next = undefined;
    if (this.late) this.abandonment.abort();
    if (!claimed) return;
    this.givingBack = this.givesBack(claimed);
    await this.givingBack;
  }

  private async givesBack(claimed: RunRound): Promise<void> {
    try {
      await this.starts?.giveBack(claimed);
    } catch (error: unknown) {
      this.warn('codecall: could not give back the run a request carries', error);
    }
  }

  /** Whether the run is not to start again for a later round, which gets how it ended instead. */
  private get runsOnce(): boolean {
    return this.resumed || this.wentOn || (this.approved && this.used) || this.next?.ended === true;
  }

  /**
   * Holds the place of the request among those of its caller, for good with `keeps`: false when none is left. A caller
   * without a name is not counted.
   */
  private async holdPlace(starts: RunStarts, keeps = false): Promise<boolean> {
    const { exchange, owner } = this;
    if (!exchange || (owner.caller === undefined && owner.session === undefined)) return true;
    const limit = this.tool.get(CodeCallConfig).getAll().runs.maxRecordsPerOwner;
    const held = this.placeQueueOf(exchange).then(() =>
      starts.holdPlace(requestRunsOf(exchange).id, owner, { limit, until: this.answersCountUntil(), keeps }),
    );
    placeSeeking.set(
      exchange,
      held.catch(() => undefined),
    );
    return held;
  }

  /** The calls of the request before this one that look for its place; the first one has it given up at the end. */
  private placeQueueOf(exchange: CarryingExchange): Promise<unknown> {
    const queue = placeSeeking.get(exchange);
    if (queue) return queue;
    const { starts, owner } = this;
    exchange.beforeEnd?.(async () => {
      await placeSeeking.get(exchange);
      await starts?.giveUpPlace(requestRunsOf(exchange).id, owner);
    });
    const none = Promise.resolve();
    placeSeeking.set(exchange, none);
    return none;
  }

  /** The run answered. One that waits for the client goes on in the next round, and one that ran nothing starts again. */
  private async endOf(answer: unknown): Promise<void> {
    this.over = true;
    if (this.gaveBack) return;
    if (this.next && !this.next.ended) await this.keepLate({ next: this.next });
    else if (this.runsOnce) await this.endWith(answer);
    else if (!this.used) await this.giveBack();
    else if (this.hadEffects) this.keepIfLate = () => this.keepAnswer(answer);
  }

  /** A run that stopped with `failure`: the next round continues one that waits for the client; another one ended. */
  private async stopFor(failure: unknown): Promise<void> {
    this.over = true;
    if (this.gaveBack) return;
    const waits = passesThroughCallTool(failure);
    if (!this.next && (isInterimSignal(failure) || (waits && (this.used || !this.claimed)))) {
      this.next = this.nextRound();
    }
    if (this.next) await this.keepLate(this.next.ended ? {} : { next: this.next });
    else if (this.runsOnce) await this.endWith(undefined);
    else if (!this.used) await this.giveBack();
    else if (this.hadEffects) await this.keepLate({});
  }

  /**
   * A run that is not to run again: a later round gets `answer`, where it can be kept, or a refusal. Without a store to
   * keep it in, a run with no effects runs again, with the client's answers it already has.
   */
  private async endWith(answer: unknown): Promise<void> {
    if (!this.exchange) return;
    if (!this.starts && answer !== undefined && !this.next) {
      this.next = this.nextRound();
      return;
    }
    this.next = { runId: this.runId, ended: true };
    if (answer === undefined) return this.keepLate({});
    this.keep = () => this.keepAnswer(answer);
    if (this.wentOn) await this.keep();
  }

  /** Keeps what the run answered; where that cannot be kept, a run that is late keeps that it ended. */
  private async keepAnswer(answer: unknown): Promise<void> {
    if (await this.keeps({ answer, tools: [...this.reached.values()] })) return;
    await this.keepLate({});
  }

  /** Keeps how a run ended that was still at work when the request was answered, for the round that asks for it. */
  private async keepLate(outcome: KeptOutcome): Promise<void> {
    if (this.wentOn) await this.keeps(outcome);
    else this.keepIfLate = () => this.keeps(outcome);
  }

  private async keeps(outcome: KeptOutcome): Promise<boolean> {
    const { starts } = this;
    if (!starts) return false;
    const { maxRecordBytes } = this.tool.get(CodeCallConfig).getAll().runs;
    try {
      const calls = (outcome.tools ?? []).filter((reached) => reached.arguments);
      const bytes = jsonBytes(outcome.answer ?? null) + (calls.length > 0 ? jsonBytes(calls) : 0);
      if (bytes > maxRecordBytes) throw new RangeError(`it takes ${bytes} bytes, over runs.maxRecordBytes`);
      if (!starts.hasRoom()) throw storeFullError();
      if (outcome.answer !== undefined && !(await this.holdPlace(starts, true))) {
        throw new RangeError('as many requests of the caller keep answers as runs.maxRecordsPerOwner allows');
      }
      await starts.keepOutcome(this.outcome, this.owner, outcome, this.answersCountUntil());
      return true;
    } catch (error: unknown) {
      this.warn('codecall: could not keep what a call answered for a later round of its request', error);
      return false;
    }
  }

  /** Waits for the runs that earlier rounds of the request left at work. */
  private async untilRunsEnded(): Promise<void> {
    const { exchange } = this;
    if (!exchange) return;
    const runs = requestRunsOf(exchange);
    for (const name of [...runs.running]) {
      const run = continuationOf(exchange.carried?.(name));
      let kept: KeptOutcome | undefined;
      try {
        kept = run && (await this.outcomeOf(run));
      } catch (error: unknown) {
        this.warn('codecall: could not read how a run of an earlier round of the request ended', error);
        throw runLookupFailedError();
      }
      if (this.tool.signal?.aborted) throw requestCancelledError();
      if (run && !kept) throw runStillRunningError(run.runId);
      runs.running = runs.running.filter((other) => other !== name);
    }
  }

  /** How a carried run ended, once it did: one left at work is waited for (see {@link waitLimitOf}). */
  private async outcomeOf({ outcome, running }: CarriedRunContinuation): Promise<KeptOutcome | undefined> {
    const { starts, exchange, owner } = this;
    if (!starts || outcome === undefined) return undefined;
    let kept = await starts.outcomeOf(outcome, owner);
    if (kept || !running || !exchange) return kept;
    let waits = true;
    void waitLimitOf(exchange).then(() => (waits = false));
    while (!kept && waits && !this.late && !this.tool.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, LOOKS_EVERY_MS));
      kept = await starts.outcomeOf(outcome, owner);
    }
    return kept;
  }

  /** How a run that is not to run again ended: what it answered, or the round it waits for the client in. */
  private async keptOutcome(run: CarriedRunContinuation): Promise<KeptOutcome> {
    const { runId, running } = run;
    let kept: KeptOutcome | undefined;
    try {
      kept = await this.outcomeOf(run);
    } catch (error: unknown) {
      this.warn('codecall: could not read what a call answered in an earlier round of its request', error);
    }
    if (kept?.next !== undefined || kept?.answer !== undefined) return kept;
    this.stop();
    throw running && !kept ? runStillRunningError(runId) : runAlreadyEndedError(runId);
  }

  private nextRound(): CarriedRunContinuation {
    const asked = this.asked !== undefined && { asked: this.asked };
    return { runId: this.runId, round: randomUUID(), until: this.answersCountUntil(), ...asked };
  }

  private answersCountUntil(): number {
    return Math.max(Date.now() + ANSWER_COUNTS_MS, this.exchange?.stateExpiresAt ?? 0);
  }

  /**
   * What the answer that is about to go out carries of this call. A run still at work that a person let go on, or that
   * reached a tool with effects, goes on, and the next round gets how it ended; another one ends here, and the retry
   * starts it again.
   */
  private async settle(late: Promise<void>): Promise<void> {
    const inTime = await Promise.race([this.stopped.then(() => true), late.then(() => false)]);
    this.late = !inTime;
    const keep = this.keep ?? this.keepIfLate;
    // It ended before it was known to be late: with nothing to keep, the retry gets what it would have in time
    const endedInTime = inTime || (this.over && !keep);
    this.wentOn = !endedInTime && this.started && (this.approved || this.hadEffects);
    if (inTime) await this.keep?.();
    else if (endedInTime) await this.givingBack;
    else if (this.wentOn) await keep?.();
    else await this.giveBack();
    const stillRuns = { runId: this.runId, ended: true as const, ...(this.starts && { running: true as const }) };
    const next = this.wentOn ? stillRuns : this.next;
    if (next && this.exchange)
      carryRun(this.exchange, this.name, { ...next, ...(next.ended && { outcome: this.outcome }) });
  }

  private warn(message: string, error: unknown): void {
    this.logger?.warn(message, { error: error instanceof Error ? error.message : String(error) });
  }
}
