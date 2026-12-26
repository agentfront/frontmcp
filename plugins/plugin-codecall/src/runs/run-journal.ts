import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import { TOOL_CALL_ERROR_CODES } from '../errors';
import { keptValueCallOf } from '../kept-values/kept-value-script';
import { toPlainJson } from '../utils/plain-json';
import { toolReachedBy } from './call-stage';
import type {
  CodeCallCallDecision,
  CodeCallCallPhase,
  CodeCallJournalEntry,
  CodeCallScriptError,
} from './run-record.types';
import type { RunReplay } from './run-replay';
import { RunStops } from './run-stops';

const PHASE_BY_ERROR_CODE: Partial<Record<string, CodeCallCallPhase>> = {
  [TOOL_CALL_ERROR_CODES.SELF_REFERENCE]: 'access',
  [TOOL_CALL_ERROR_CODES.ACCESS_DENIED]: 'access',
  [TOOL_CALL_ERROR_CODES.NOT_FOUND]: 'access',
  [TOOL_CALL_ERROR_CODES.VALIDATION]: 'input',
  [TOOL_CALL_ERROR_CODES.RATE_LIMITED]: 'limit',
  [TOOL_CALL_ERROR_CODES.RESULT_TOO_LARGE]: 'result',
};

/** Whether an entry's call reached its tool: it succeeded, is still running, or failed once its tool had run. */
export function reachedTool(entry: CodeCallJournalEntry): boolean {
  return entry.outcome !== 'failure' || entry.phase === 'execute' || entry.phase === 'result';
}

/** The longest tool name a journal entry keeps: a script can pass any string as one. */
const MAX_TOOL_NAME_CHARS = 128;

const encoder = new TextEncoder();

/** The size of a value: UTF-8 bytes of its JSON. */
export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? '').byteLength;
}

/** SHA-256 (hex) of the arguments' canonical JSON. */
export function argumentsHashOf(args: unknown): string {
  try {
    return sha256Hex(canonicalJson(args ?? null));
  } catch {
    return sha256Hex(JSON.stringify(args) ?? '');
  }
}

/** A tool name as a journal entry keeps it. */
export function journalToolNameOf(tool: string): string {
  return String(tool).slice(0, MAX_TOOL_NAME_CHARS);
}

/**
 * Journal entries without what replaying them needs (results, arguments, errors, refusals): what a run that did not
 * pause keeps.
 */
export function journalMetadataOf(entries: readonly CodeCallJournalEntry[]): CodeCallJournalEntry[] {
  return entries.map(
    ({ result: _result, arguments: _args, error: _error, decision: _decision, arrivedAtMs: _at, ...metadata }) =>
      metadata,
  );
}

/** A failed call's error as the script got it: its name, code and message. */
function scriptErrorOf(error: unknown): CodeCallScriptError {
  const { name, code, message } = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  return {
    ...(typeof name === 'string' && { name }),
    ...(typeof code === 'string' && { code }),
    message: typeof message === 'string' ? message : String(error),
  };
}

/**
 * A failed call's phase: `execute` once the call flow entered its tool, whatever the error's code says; else from its
 * code. An error whose code names no phase, such as a hook's own, is one of `access` when the tool is known not to have
 * been reached; when that is not known, the call counts as one that may have run.
 */
function phaseOf(error: unknown): CodeCallCallPhase {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const phase = typeof code === 'string' ? PHASE_BY_ERROR_CODE[code] : undefined;
  const reached = toolReachedBy(error);
  if (reached && phase !== 'result') return 'execute';
  return phase ?? (reached === false ? 'access' : 'execute');
}

/** How a call recorded by {@link RunJournal.begin} ends. */
export interface RunJournalCall {
  succeed(result: unknown): void;
  fail(error: unknown): void;
}

/** A call's arguments and result, kept in memory only for `trace.values`. */
export interface RunCallValues {
  arguments: unknown;
  result?: unknown;
}

/** Told when a call starts and when it ends, with its values when they are kept. */
export interface RunJournalObserver {
  callStarted(entry: CodeCallJournalEntry): void;
  callEnded(entry: CodeCallJournalEntry, values?: RunCallValues): void;
}

export interface RunJournalOptions {
  /** Keep each call's result, or the error the script got, in its entry, for replaying the run (`runs.resume`). */
  keepResults?: boolean;
  /** Whether a call of `tool` keeps its arguments with its result: a tool whose `authorities` may read them. */
  keepsArgumentsOf?: (tool: string) => boolean;
  /** The replay of the run: what it answers from the run it replays, and the clock and random values it records. */
  replay?: RunReplay;
  /** The most bytes of results, arguments and errors `keepResults` keeps; past it they are dropped, and the run cannot pause. */
  maxResultBytes?: number;
  /** Keep each call's arguments and result beside its entry, never in it (`trace.values`). */
  keepValues?: boolean;
  observer?: RunJournalObserver;
}

/** The journal of one run: an entry per tool call, in the order the host's tool handler was entered. */
export class RunJournal {
  private readonly entries: CodeCallJournalEntry[] = [];
  private readonly unsettledStartTimes = new Map<CodeCallJournalEntry, number>();
  private readonly values = new Map<CodeCallJournalEntry, RunCallValues>();
  private readonly mootPositions = new Set<number>();
  private readonly enteredPositions = new Set<number>();
  private calledOff = false;
  private readonly changeWaiters = new Set<() => void>();
  private closed = false;
  private keptResultBytes = 0;
  private resultsDropped = false;
  /** The answers that stop the run, held while its other calls settle (see {@link RunStops}). */
  readonly stops: RunStops;

  constructor(private readonly options: RunJournalOptions = {}) {
    this.stops = new RunStops({
      running: () => this.running(),
      changed: () => this.changed(),
      arrivals: () => this.options.replay?.callsSeen ?? this.entries.length,
      replaying: () => (this.callsNotMade.length > 0 ? (this.options.replay?.recordedEntries.length ?? 0) : 0),
      moot: (callIndex) => this.markMoot(callIndex + 1),
    });
  }

  get replay(): RunReplay | undefined {
    return this.options.replay;
  }

  /**
   * Records a call as the tool handler is entered, at its position when Enclave numbered it (`callIndex`); a `keep` or
   * `recall` never shows its values in the trace, which are kept data, and keeps its result for a replay as any call does.
   */
  begin(tool: string, args: unknown, callIndex?: number): RunJournalCall {
    const keptValueCall = keptValueCallOf(tool, args);
    const entry = this.add({
      position: callIndex === undefined ? this.entries.length + 1 : callIndex + 1,
      tool: journalToolNameOf(tool),
      ...keptValueCall,
      argumentsHash: argumentsHashOf(args),
      outcome: 'unfinished',
      durationMs: 0,
    });
    this.unsettledStartTimes.set(entry, Date.now());
    if (this.options.keepValues && !keptValueCall.kind) this.values.set(entry, { arguments: args });
    const keptArguments = keptValueCall.kind ? undefined : this.argumentsToKeep(tool, args, callIndex);
    this.options.observer?.callStarted(entry);
    this.notify();
    return {
      succeed: (result) => {
        if (!this.settle(entry)) return;
        const snapshot = toPlainJson(result);
        entry.outcome = 'success';
        entry.resultBytes = jsonBytes(snapshot);
        if (this.keepsResult(entry.resultBytes + (keptArguments ? jsonBytes(keptArguments) : 0))) {
          entry.result = snapshot;
          if (keptArguments) entry.arguments = keptArguments;
        }
        const values = this.values.get(entry);
        if (values) values.result = snapshot;
        this.ended(entry);
      },
      fail: (error) => {
        if (!this.settle(entry)) return;
        entry.outcome = 'failure';
        entry.phase = phaseOf(error);
        const scriptError = scriptErrorOf(error);
        if (this.keepsResult(jsonBytes(scriptError))) entry.error = scriptError;
        this.ended(entry);
      },
    };
  }

  /** Whether the journal keeps what replaying its run needs: the runtime records its reads, and its results fit. */
  get replayable(): boolean {
    return !this.resultsDropped && this.options.replay?.recordsReads === true;
  }

  /** Whether the run can hold an answer that stops it while its other calls settle: only a run that can pause. */
  get holdsStops(): boolean {
    return !this.closed && this.replayable;
  }

  /**
   * Marks the call at `position` moot: a `needs_approval` of another call stopped the run before the script got its
   * answer.
   */
  markMoot(position: number): void {
    this.mootPositions.add(position);
  }

  /** Whether the call at `position` is moot (see {@link markMoot}). */
  isMoot(position: number): boolean {
    return this.mootPositions.has(position);
  }

  /** Whether no further call enters its tool (see {@link callOff}). */
  get isCalledOff(): boolean {
    return this.calledOff;
  }

  /** Asked as the call at `callIndex` is about to enter its tool, which may act from then on: false after {@link callOff}. */
  mayEnterTool(callIndex: number | undefined): boolean {
    if (this.calledOff) return false;
    if (callIndex !== undefined) this.enteredPositions.add(callIndex + 1);
    return true;
  }

  /**
   * Keeps every call that has not entered its tool yet from it, for an answer that says that these did not run. A run
   * that pauses has none: each of its calls ended.
   */
  callOff(): void {
    this.calledOff = true;
  }

  /** Whether the run ended with this call in its tool, which may still go on: what it did is not known. */
  isUnderWay({ outcome, position }: CodeCallJournalEntry): boolean {
    return outcome === 'unfinished' && this.enteredPositions.has(position);
  }

  /** How many calls are running in their tools now. */
  running(): number {
    return this.unsettledStartTimes.size;
  }

  /** Settles at the next change: a call starts, settles or is refused, or the journal closes. */
  changed(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => this.changeWaiters.add(resolve));
  }

  /**
   * Records a call a call-phase decision (the review's, or a budget's) refused before it reached the tool handler, as
   * the decision goes to the script.
   */
  refuse(tool: string, args: unknown, callIndex: number, decision: CodeCallCallDecision): void {
    if (this.closed) return;
    this.options.replay?.released(callIndex);
    const entry = this.add({
      position: callIndex + 1,
      tool: journalToolNameOf(tool),
      argumentsHash: argumentsHashOf(args),
      outcome: 'failure',
      phase: 'review',
      durationMs: 0,
    });
    const kept = toPlainJson<CodeCallCallDecision>(decision);
    if (this.keepsResult(jsonBytes(kept))) entry.decision = kept;
    this.options.observer?.callStarted(entry);
    this.ended(entry);
  }

  /** The entries so far, without closing the journal. */
  entriesSoFar(): readonly CodeCallJournalEntry[] {
    return this.entries;
  }

  /** The calls of the run this one replays that it has not made again so far: they ran, though no entry here says so. */
  get callsNotMade(): CodeCallJournalEntry[] {
    const made = new Set(this.entries.map((entry) => entry.position));
    return (this.options.replay?.recordedEntries ?? []).filter((entry) => !made.has(entry.position));
  }

  /** The calls of the whole run, by position: those of the run it replays as their record has them, and its own. */
  get entriesOfRun(): CodeCallJournalEntry[] {
    const { replay } = this.options;
    const own = this.entries.filter(({ position }) => !replay?.replays(position - 1));
    return [...(replay?.recordedEntries ?? []), ...own].sort((left, right) => left.position - right.position);
  }

  /** The arguments and result of a call, when `keepValues` is on. */
  valuesOf(entry: CodeCallJournalEntry): RunCallValues | undefined {
    return this.values.get(entry);
  }

  /** Ends the journal: a call still running stays `unfinished`, and nothing changes an entry after. */
  close(): readonly CodeCallJournalEntry[] {
    for (const entry of [...this.unsettledStartTimes.keys()]) {
      this.settle(entry);
      this.ended(entry);
    }
    this.closed = true;
    this.stops.close();
    this.notify();
    return this.entries;
  }

  /**
   * The arguments the call runs with, where its entry keeps them: the corrected ones for the call a resume runs live, and
   * those of the record for a call it answers from there.
   */
  private argumentsToKeep(tool: string, args: unknown, callIndex?: number): Record<string, unknown> | undefined {
    const { keepResults, keepsArgumentsOf, replay } = this.options;
    if (!keepResults) return undefined;
    if (callIndex !== undefined && replay?.replays(callIndex)) return replay.recordedArgumentsOf(callIndex);
    if (!keepsArgumentsOf?.(tool)) return undefined;
    const ranWith = callIndex === undefined ? args : (replay?.argumentsFor(callIndex, args) ?? args);
    return toPlainJson<Record<string, unknown>>(ranWith) ?? {};
  }

  /** Whether a result, error or decision of `bytes` is kept: while `keepResults` is on and the kept ones fit. */
  private keepsResult(bytes: number): boolean {
    if (!this.options.keepResults || this.resultsDropped) return false;
    this.keptResultBytes += bytes;
    const { maxResultBytes } = this.options;
    if (maxResultBytes === undefined || this.keptResultBytes <= maxResultBytes) return true;
    this.resultsDropped = true;
    for (const entry of this.entries) {
      delete entry.result;
      delete entry.arguments;
      delete entry.error;
      delete entry.decision;
    }
    return false;
  }

  /** Adds an entry in position order: calls reach the tool handler out of order when a review hook answers late. */
  private add(entry: CodeCallJournalEntry): CodeCallJournalEntry {
    let index = this.entries.length;
    while (index > 0 && this.entries[index - 1].position > entry.position) index--;
    this.entries.splice(index, 0, entry);
    return entry;
  }

  private ended(entry: CodeCallJournalEntry): void {
    this.options.observer?.callEnded(entry, this.values.get(entry));
    this.notify();
  }

  private notify(): void {
    const waiters = [...this.changeWaiters];
    this.changeWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private settle(entry: CodeCallJournalEntry): boolean {
    const startedAt = this.unsettledStartTimes.get(entry);
    if (this.closed || startedAt === undefined) return false;
    entry.durationMs = Date.now() - startedAt;
    this.unsettledStartTimes.delete(entry);
    return true;
  }
}
