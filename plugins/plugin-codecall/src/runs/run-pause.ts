import { randomUUID } from '@frontmcp/utils';

import type { CodeCallRunsOptions } from '../codecall.types';
import { keptNamesOf } from '../kept-values/kept-value-script';
import { argumentsHashOf, reachedTool, type RunJournal } from './run-journal';
import type { CodeCallRunInput } from './run-record.store';
import type {
  CarriedRunContinuation,
  CodeCallJournalEntry,
  CodeCallRunPause,
  CodeCallRunStatus,
} from './run-record.types';
import { isReplayable, type RunReplay, type RunReplayPending, type RunReplaySource } from './run-replay';

/** What the agent is told about a paused run, besides its `runId`. */
export interface CodeCallPausedAnswer {
  /** The call the run stopped before: it did not run. */
  call: { position: number; tool: string };
  expiresAt: string;
}

/** A run record saved `paused`, and how long it is kept. */
export interface PausedRun {
  run: CodeCallRunInput;
  ttlSeconds: number;
}

/** The statuses of a call-phase decision that stops a run before its call: the review's, or a budget's. */
const DECISION_STATUSES: ReadonlySet<string> = new Set(['needs_approval', 'needs_changes', 'denied']);

/** The statuses of a run a failure it did not catch ended: the failure itself, or the failed `parallel()` it was in. */
const FAILURE_STATUSES: ReadonlySet<string> = new Set(['tool_error', 'runtime_error']);

/**
 * The call the run stopped at, before it ran: the first `needs_approval` (Enclave stops the run there); or the first
 * refusal the run ended with, uncaught, alone or in a failed `parallel()`'s error: a call-phase `needs_changes` or
 * `denied`, or a call the call flow refused before its tool ran (its input, or a budget as it entered the tool). A
 * refusal the error does not name, or after which another call reached the host, was caught: the run did not stop there.
 */
function stoppedAtOf(
  status: CodeCallRunStatus,
  journal: RunJournal,
  replay: RunReplay,
): CodeCallJournalEntry | undefined {
  const entries = journal.entriesSoFar();
  if (status === 'needs_approval') return entries.find((entry) => entry.decision?.decision === status);
  const refusedThere = (entry: CodeCallJournalEntry): boolean => {
    const callIndex = entry.position - 1;
    if (!replay.endedWithCallAt(callIndex)) return false;
    if (DECISION_STATUSES.has(status)) return entry.decision?.decision === status;
    return FAILURE_STATUSES.has(status) && !entry.decision && replay.refusedBeforeToolAt(callIndex);
  };
  return entries.find((entry) => refusedThere(entry) && replay.releasedLast(entry.position - 1));
}

/**
 * Whether a call beside the paused one leaves the run pausable: it settled, and a resume can answer it from the
 * record or ask it again. One before the paused call is answered from the record, also a refused one whose refusal the
 * script never got, so it must be replayable; one after it that ran is answered from the record, and one that did not
 * run, or a moot one, is asked again (the script never went on from its answer).
 */
function pausableBeside(entry: CodeCallJournalEntry, pending: CodeCallJournalEntry, journal: RunJournal): boolean {
  if (!journal.hasEnded(entry)) return false;
  if (journal.isMoot(entry.position)) return true;
  if (entry.position > pending.position) return !reachedTool(entry) || isReplayable(entry);
  return isReplayable(entry);
}

/** The calls beside `pending` a resume answers from the record: the others did not run, and are asked again. */
function keptBeside(journal: RunJournal, pending: CodeCallJournalEntry): CodeCallJournalEntry[] {
  return journal
    .entriesSoFar()
    .filter(
      (entry) =>
        entry !== pending &&
        !journal.isMoot(entry.position) &&
        (entry.position < pending.position || reachedTool(entry)),
    );
}

/** Where a resume of the run paused at `pending` replays: up to the call, or the last call after it the record keeps. */
interface ReplayExtent {
  kept: CodeCallJournalEntry[];
  /** The last call a resume answers from the record, or the paused call. */
  lastIndex: number;
  /** Whether the record is every call before the paused one and none after it, which Enclave judges by their times. */
  prefix: boolean;
}

function replayExtentOf(journal: RunJournal, pending: CodeCallJournalEntry): ReplayExtent {
  const kept = keptBeside(journal, pending);
  const lastIndex = Math.max(pending.position, ...kept.map((entry) => entry.position)) - 1;
  const prefix = kept.length === pending.position - 1 && kept.every((entry, index) => entry.position === index + 1);
  return { kept, lastIndex, prefix };
}

/**
 * Whether the corrected arguments the run was resumed with are for another call than `pending`, one that did not run and
 * whose answer the script never got. A pause keeps those of its own call only, and a call that has corrected arguments
 * is made with these or not at all, so such a run ends instead of pausing.
 */
function losesCorrection(journal: RunJournal, pending: CodeCallJournalEntry, kept: CodeCallJournalEntry[]): boolean {
  const corrected = journal.replay?.correctedCall;
  if (!corrected || corrected.position === pending.position) return false;
  return journal.isUnheard(corrected.position) || !kept.some(({ position }) => position === corrected.position);
}

/**
 * The call a run stopped before, when the run can pause there (see {@link stoppedAtOf}): every call of the run settled
 * (a `parallel()`'s calls beside it too), the calls before it are answered again as the script got them (none of them
 * another `needs_approval`), replaying the calls a resume answers from the record stays clear of Enclave's detectors,
 * and the run kept to the record it replays itself. Nothing the tool or its error says decides it. With `onceSettled`,
 * whether the run could pause there had each of its calls settled in time, as they may when the script runs again.
 */
export function pendingCallOf(
  status: CodeCallRunStatus,
  journal: RunJournal,
  { onceSettled = false } = {},
): CodeCallJournalEntry | undefined {
  const { replay } = journal;
  if (!replay?.keepsToRecord({ ended: true }) || !journal.replayable) return undefined;
  const pending = stoppedAtOf(status, journal, replay);
  if (!pending) return undefined;
  const isLeftOut = (entry: CodeCallJournalEntry) => onceSettled && !journal.hasEnded(entry);
  const beside = journal.entriesSoFar().filter((entry) => entry !== pending && !isLeftOut(entry));
  if (!beside.every((entry) => pausableBeside(entry, pending, journal))) return undefined;
  const { kept, lastIndex, prefix } = replayExtentOf(journal, pending);
  if (losesCorrection(journal, pending, kept)) return undefined;
  return replay.replaysWithinDetectors(lastIndex, prefix) ? pending : undefined;
}

/**
 * The call a run a client signal stopped pauses at: the first call, by position, that failed with a signal (the others
 * are moot, and run again). It pauses there when every call of the run settled, the calls a retry answers from the
 * record are replayable, and replaying them stays clear of Enclave's detectors.
 */
export function clientPendingCallOf(journal: RunJournal, stopped: Iterable<number>): CodeCallJournalEntry | undefined {
  const { replay } = journal;
  const first = Math.min(...stopped);
  if (!replay?.keepsToRecord({ ended: true }) || !journal.replayable || !Number.isFinite(first)) return undefined;
  const pending = journal.entriesSoFar().find((entry) => entry.position === first);
  if (!pending) return undefined;
  const beside = journal.entriesSoFar().filter((entry) => entry !== pending);
  if (!beside.every((entry) => pausableBeside(entry, pending, journal))) return undefined;
  const { kept, lastIndex, prefix } = replayExtentOf(journal, pending);
  if (losesCorrection(journal, pending, kept)) return undefined;
  return replay.replaysWithinDetectors(lastIndex, prefix) ? pending : undefined;
}

/**
 * Whether the run could still pause at the call its call-phase hooks are asked about now, or at the call at
 * `callIndex` stopped as it enters its tool: it keeps what a replay needs, and its calls so far stay clear of Enclave's
 * detectors. Calls still running count for it: the run waits for them before it stops (see `RunStops`), and only a
 * call that never settles keeps it from pausing.
 */
export function pausableSoFar(journal: RunJournal, callIndex?: number): boolean {
  const { replay } = journal;
  if (!replay?.keepsToRecord({ ended: false }) || !journal.replayable) return false;
  return replay.replaysWithinDetectors(Math.max(callIndex ?? -1, replay.lastCallIndex));
}

/**
 * What replays a run up to `pending`, the call it stopped before: the calls a resume answers from the record (those
 * before it, and those after it that ran, a `parallel()`'s), with their results, and what it read before the last of
 * them reached the host. The corrected arguments `previous` had for that same call stay with it.
 */
export function resumeSourceOf(
  journal: RunJournal,
  pending: CodeCallJournalEntry,
  previous?: RunReplaySource,
): RunReplaySource & { pending: RunReplayPending } {
  const arrivalOf = (position: number) => journal.replay?.arrivalOf(position - 1);
  const { position, tool, argumentsHash } = pending;
  const call = { position, tool, argumentsHash, arrivedAtMs: arrivalOf(position) };
  const sameCall = previous?.pending?.call.position === pending.position;
  const corrected = sameCall ? previous?.pending?.arguments : undefined;
  const { kept, lastIndex } = replayExtentOf(journal, pending);
  return {
    journal: kept.map((entry) => ({ ...entry, arrivedAtMs: arrivalOf(entry.position) })),
    ...journal.replay?.readsBefore(lastIndex),
    pending: { call, ...(corrected && { arguments: corrected }) },
    ...(previous?.sentArguments && { sentArguments: previous.sentArguments }),
  };
}

/**
 * What the attempt after a person approved the call `journal`'s attempt stopped at replays: that attempt up to the call,
 * when it can pause there, or `previous` when no call reached its tool live in it. Undefined when a call did that the
 * next attempt would run again: then it must not run.
 */
export function retrySourceOf(
  status: CodeCallRunStatus,
  journal: RunJournal,
  previous?: RunReplaySource,
): { source?: RunReplaySource } | undefined {
  const pending = pendingCallOf(status, journal);
  if (pending) return { source: resumeSourceOf(journal, pending, previous) };
  const { replay } = journal;
  const ranLive = journal
    .entriesSoFar()
    .some((entry) => !replay?.replays(entry.position - 1) && (reachedTool(entry) || journal.isOnItsWay(entry)));
  return ranLive ? undefined : { source: previous };
}

/**
 * The record of a run that stopped before a call that did not run, saved `paused` so `codecall.resume` can run it
 * again from its journal: undefined when it cannot pause, or its lifetime is over. It keeps the results and reads of
 * the calls before the paused one, which no other record keeps.
 */
export function pausedRunOf(
  run: CodeCallRunInput,
  answer: CodeCallRunStatus,
  journal: RunJournal,
  script: { script: string; allowedTools?: string[] },
  limits: CodeCallRunsOptions['pause'],
  previous?: RunReplaySource,
  now = Date.now(),
): PausedRun | undefined {
  const pending = pendingCallOf(answer, journal);
  return pending && pausedAt(pending, { run, answer, journal, script, limits, previous, now });
}

/** What a run a client signal stopped is kept as, as {@link pausedRunOf} keeps it, at {@link clientPendingCallOf}. */
export function clientPausedRunOf(
  run: CodeCallRunInput,
  journal: RunJournal,
  stop: { positions: Iterable<number>; code: string },
  script: { script: string; allowedTools?: string[] },
  limits: CodeCallRunsOptions['pause'],
  previous?: RunReplaySource,
  now = Date.now(),
): PausedRun | undefined {
  const pending = clientPendingCallOf(journal, stop.positions);
  const client = { code: stop.code };
  return pending && pausedAt(pending, { run, answer: 'tool_error', journal, script, limits, previous, now, client });
}

interface PauseInput {
  run: CodeCallRunInput;
  answer: CodeCallRunStatus;
  journal: RunJournal;
  script: { script: string; allowedTools?: string[] };
  limits: CodeCallRunsOptions['pause'];
  previous?: RunReplaySource;
  now: number;
  client?: { code: string };
}

function pausedAt(
  pending: CodeCallJournalEntry,
  { run, answer, journal, script, limits, previous, now, client }: PauseInput,
): PausedRun | undefined {
  const expiresAt = Math.min(
    now + limits.waitSeconds * 1000,
    Date.parse(run.startedAt) + limits.lifetimeSeconds * 1000,
  );
  if (!(expiresAt > now)) return undefined;
  const source = resumeSourceOf(journal, pending, previous);
  const { journal: entries, clock, random, outputs, pending: resumed, sentArguments } = source;
  const pause: CodeCallRunPause = {
    id: randomUUID(),
    call: resumed.call,
    answer,
    expiresAt: new Date(expiresAt).toISOString(),
    script: script.script,
    ...(script.allowedTools && { allowedTools: script.allowedTools }),
    ...(resumed.arguments && { arguments: resumed.arguments }),
    ...(sentArguments && { sentArguments }),
    ...(needsReplayedCalls(journal, pending) && { needsReplayedCalls: true }),
    ...(client && { client }),
  };
  return {
    run: { ...run, status: 'paused', journal: [...entries], clock, random, outputs, pause },
    ttlSeconds: Math.ceil((expiresAt - now) / 1000),
  };
}

/** Whether replaying the run up to its last recorded call needs a runtime that judges replayed calls by their times. */
function needsReplayedCalls(journal: RunJournal, pending: CodeCallJournalEntry): boolean {
  const { lastIndex, prefix } = replayExtentOf(journal, pending);
  return journal.replay?.needsCallTimes(lastIndex, prefix) === true;
}

/** The position of the call the corrected arguments `args` were sent for before; undefined when they were not. */
export function sentForCallOf(pause: CodeCallRunPause, args: Record<string, unknown>): number | undefined {
  return sentArgumentsOf(pause)?.[argumentsHashOf(args)];
}

/** `pause` with the corrected arguments `args` for its call. Those sent for another call before stay noted for that one. */
export function correctedPauseOf(pause: CodeCallRunPause, args: Record<string, unknown>): CodeCallRunPause {
  const sentArguments = { [argumentsHashOf(args)]: pause.call.position, ...sentArgumentsOf(pause) };
  return { ...pause, arguments: args, sentArguments };
}

/** What the run's resumes sent so far, with the arguments the pause keeps, which an earlier version did not note. */
export function sentArgumentsOf({ call, arguments: kept, sentArguments }: CodeCallRunPause) {
  return kept ? { [argumentsHashOf(kept)]: call.position, ...sentArguments } : sentArguments;
}

/** What the client's retry carries of a run paused at `pause`: the answers it brings are about the call as it is now. */
export function continuationAt(runId: string, { id, arguments: kept }: CodeCallRunPause): CarriedRunContinuation {
  return { runId, pauseId: id, ...(kept && { argumentsHash: argumentsHashOf(kept) }) };
}

/**
 * Every call of `calls`, in position order, each tool named once: `calls 1, 3-14 ("orders.note"), call 2 ("orders.get")`.
 * One without its tool's name is told by its position.
 */
function callsInShort(calls: ReadonlyArray<{ position: number; tool?: string }>): string {
  const rangesByTool = new Map<string | undefined, Array<{ from: number; to: number }>>();
  for (const { position, tool } of calls) {
    const ranges = rangesByTool.get(tool) ?? [];
    rangesByTool.set(tool, ranges);
    const last = ranges.at(-1);
    if (last?.to === position - 1) last.to = position;
    else ranges.push({ from: position, to: position });
  }
  const named = [...rangesByTool].map(([tool, ranges]) => {
    const positions = ranges.map(({ from, to }) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
    return `${/^\d+$/.test(positions) ? 'call' : 'calls'} ${positions}${tool === undefined ? '' : ` ("${tool}")`}`;
  });
  return named.join(', ') || 'none of its calls';
}

/**
 * What the agent is told of the calls that had not ended as the run did: those in review and those on their way to their
 * tools, which do not run once the journal's `callOff()` is called, those in their tools or approved, and the values a
 * `keep` was still writing, which can replace what a new script keeps under that name. Empty when each call ended.
 * `maySee` tells the tools this caller can discover: a call that did not get to another one is told without its name.
 */
export function unfinishedCallsOf(journal: RunJournal, maySee: (tool: string) => boolean): string {
  const calls = journal.entriesSoFar();
  const didNotRun = [...calls.filter((entry) => journal.isOnItsWay(entry)), ...journal.callsInReview]
    .sort((left, right) => left.position - right.position)
    .map(({ position, tool }) => ({ position, ...(maySee(tool) && { tool }) }));
  const underWay = calls.filter((entry) => journal.isUnderWay(entry));
  const notes: string[] = [];
  if (didNotRun.length > 0) notes.push(`Did not run, as the run ended first: ${callsInShort(didNotRun)}`);
  if (underWay.length > 0) {
    notes.push(
      `Still under way when the run ended: ${callsInShort(underWay)}; check the effect of each before you send it again`,
    );
  }
  const beingKept = calls.filter(({ kind, outcome }) => kind === 'keep' && outcome === 'unfinished');
  if (beingKept.length > 0) {
    const names = [...new Set(beingKept.map(({ name }) => JSON.stringify(name ?? '')))].join(', ');
    notes.push(`Still being kept when the run ended: ${names}; a new script needs another name for it`);
  }
  return notes.join('. ');
}

/**
 * What the agent is told of a resumed run that is over, when the call it had corrected arguments for did not run with
 * them: that call, those that ran, so that a new script does not make them again, and those that had not ended (see
 * {@link unfinishedCallsOf}). Undefined when that call ran, when the script got its refusal and went on to its end, or
 * when the run had no corrected arguments. A call that used its approval and had not entered its tool yet is told as one
 * that can still run.
 */
export function correctedCallNotRunOf(
  journal: RunJournal,
  status: CodeCallRunStatus,
  maySee: (tool: string) => boolean,
): string | undefined {
  const corrected = journal.replay?.correctedCall;
  if (!corrected) return undefined;
  const calls = journal.entriesOfRun.filter(
    ({ kind, position }) => kind === undefined && !journal.isMoot(position) && !journal.isUnheard(position),
  );
  const ran = calls.filter((entry) => entry.outcome !== 'unfinished' && reachedTool(entry));
  const underWay = calls.filter((entry) => journal.isUnderWay(entry));
  const made = calls.find(({ position }) => position === corrected.position);
  const isApproved = made !== undefined && journal.isApprovedOnItsWay(made);
  if (made && (status === 'ok' || ran.includes(made) || (underWay.includes(made) && !isApproved))) return undefined;
  const whatHappened = isApproved ? 'used its approval and can still run' : 'did not run';
  const notes = [
    `The run is over, and nothing resumes it: call ${corrected.position} ("${corrected.tool}") ${whatHappened} with the ` +
      `corrected arguments. Already ran: ${callsInShort(ran)}; send only the calls that did not run, in a new script`,
  ];
  const unfinished = unfinishedCallsOf(journal, maySee);
  if (unfinished) notes.push(unfinished);
  if (keptNamesOf(journal.entriesOfRun).length > 0) {
    notes.push(
      'A value that "kept" names can expire or be replaced: recall(name) then gives undefined or the newer value',
    );
  }
  return notes.join('. ');
}

/** What the agent is told about a paused run. */
export function pausedAnswerOf(pause: CodeCallRunPause): CodeCallPausedAnswer {
  return { call: { position: pause.call.position, tool: pause.call.tool }, expiresAt: pause.expiresAt };
}
