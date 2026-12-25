import { PublicMcpError } from '@frontmcp/sdk';

import { journalMetadataOf } from '../runs/run-journal';
import { correctedPauseOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunCaller, CodeCallRunStore } from '../runs/run-record.store';

/** The error for a run that is over for this caller: no resume of it makes a call any more. */
export class RunIsOverError extends PublicMcpError {}

/** A run the caller cannot read: it expired, was never kept, or is another caller's. */
export function runNotFoundError(runId: string): PublicMcpError {
  return new RunIsOverError(
    `Run "${runId}" was not found: it expired, was never kept, or belongs to another caller`,
    'RUN_NOT_FOUND',
    404,
  );
}

/** A run that is not paused, so it cannot be resumed or cancelled. */
export function runNotPausedError(runId: string, status: string): PublicMcpError {
  return new PublicMcpError(`Run "${runId}" is not paused: it is ${status}`, 'RUN_NOT_PAUSED', 409);
}

/** A run that ended with `status`. */
function runEndedError(runId: string, status: string): PublicMcpError {
  return new RunIsOverError(
    `Run "${runId}" is not paused: it is ${status}. It has ended, and nothing resumes it`,
    'RUN_NOT_PAUSED',
    409,
  );
}

/** What to do instead of a resume: were the run resumed later, it would make the paused call of a new script again. */
export const CANCEL_FIRST =
  'cancel this run with codecall:cancel before you send the calls that did not run in a new script';

/** What a refused resume adds when the server could not note its arguments, and so would not know them again. */
export const ARGUMENTS_NOT_NOTED =
  'the server could not note its arguments: send them again only with the "position" of the call they are for';

/** `error`, a refused resume's, with {@link ARGUMENTS_NOT_NOTED}; one without a public message is the store's. */
export function argumentsNotNotedError(runId: string, error: unknown): PublicMcpError {
  const { message, code, statusCode } =
    error instanceof PublicMcpError
      ? error
      : new PublicMcpError(`Run "${runId}" could not be read: nothing was run`, 'RUN_LOOKUP_FAILED', 503);
  return new PublicMcpError(`${message}, and ${ARGUMENTS_NOT_NOTED}`, code, statusCode);
}

/** Corrected arguments that would leave the paused run's record over `runs.maxRecordBytes`: the run stays as it was. */
function runCorrectionTooLargeError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" was not resumed: with the corrected arguments, and what it notes of those sent before, its record ` +
      'would pass runs.maxRecordBytes, so it stays paused with its arguments as they were',
    'RUN_CORRECTION_TOO_LARGE',
    413,
  );
}

/** A paused run whose replay needs an Enclave this server does not have: it stays paused for one that has it. */
export function runNeedsReplayedCallsError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" stays paused: replaying it needs @enclave-vm/core 2.21.1 or later, which judges replayed calls by ` +
      'their recorded times. Resume it on a server that has it.',
    'RUN_NEEDS_REPLAYED_CALLS',
    409,
  );
}

/** The caller's paused run `runId`, or the error that says why it cannot be resumed or cancelled. */
export async function readPausedRun(
  runs: CodeCallRunStore,
  runId: string,
  caller: CodeCallRunCaller,
): Promise<CodeCallPausedRunRecord> {
  const paused = await runs.readPaused(runId, caller);
  if (paused) return paused;
  const record = await runs.read(runId, caller);
  if (!record || record.status === 'paused') throw runNotFoundError(runId);
  if (record.status === 'resuming') throw runNotPausedError(runId, record.status);
  throw runEndedError(runId, record.status);
}

/** A paused run whose pause this caller holds. */
interface HeldPause {
  /** The run as it is stored now, with the corrected arguments of the resume that holds the pause. */
  run: CodeCallPausedRunRecord;
  remainingSeconds: () => number;
  release: () => Promise<void>;
}

/** A claim on a paused run's pause, and how to give it back with the run kept paused. */
export interface PauseClaim extends Pick<HeldPause, 'run'> {
  /** Keeps the run paused at the pause, with the corrected arguments the resume sent, and releases the claim. */
  keepPaused: () => Promise<boolean>;
}

/**
 * Keeps the `correctedArguments` a resume sent in the run's pause, before anything is checked about them, and returns
 * the run with them. It stays paused, and from then on makes the paused call with them only: also when that resume is
 * refused or fails, and a later one sends no arguments.
 */
export async function keepCorrection(
  runs: CodeCallRunStore,
  paused: CodeCallPausedRunRecord,
  caller: CodeCallRunCaller,
  correctedArguments: Record<string, unknown>,
): Promise<CodeCallPausedRunRecord> {
  const { run, remainingSeconds, release } = await holdPause(runs, paused, caller, 0, correctedArguments);
  try {
    await runs.keep(caller, run, Math.max(1, remainingSeconds()));
  } finally {
    await release();
  }
  return run;
}

/**
 * Claims the run's pause for this caller, once, and keeps the run `resuming`, so no later read takes it for paused. The
 * claim outlives the pause by `runMs`, the time the resumed run may take; a pause that expired meanwhile is not found.
 * A failure before the resumed run starts releases the claim and keeps the run paused, so it can be resumed again; so
 * does the claim's `keepPaused`, for a resumed run that ended before any call (its script review refused it, or failed).
 * The pause it keeps holds `correctedArguments`; those that would not let the pause be kept whole are refused, and leave
 * it as it was.
 */
export async function claimPausedRun(
  runs: CodeCallRunStore,
  paused: CodeCallPausedRunRecord,
  caller: CodeCallRunCaller,
  runMs: number,
  correctedArguments?: Record<string, unknown>,
): Promise<PauseClaim> {
  const { run, remainingSeconds, release } = await holdPause(runs, paused, caller, runMs, correctedArguments);
  const keepPaused = async (): Promise<boolean> => {
    try {
      if (remainingSeconds() < 1) return false;
      await runs.keep(caller, run, remainingSeconds());
      return true;
    } finally {
      await release();
    }
  };
  const resuming = { ...run, status: 'resuming' as const, journal: journalMetadataOf(run.journal), pause: undefined };
  const ttlSeconds = claimSecondsOf(remainingSeconds(), runMs);
  try {
    await runs.keep(caller, { ...resuming, clock: undefined, random: undefined, outputs: undefined }, ttlSeconds);
  } catch (error: unknown) {
    await keepPaused().catch(() => undefined);
    throw error;
  }
  return { run, keepPaused };
}

/**
 * Claims the pause of `paused`, and reads the run again under the claim: another resume may have kept its corrected
 * arguments since `paused` was read, and what the run notes of them is never lost.
 */
async function holdPause(
  runs: CodeCallRunStore,
  { runId, pause }: CodeCallPausedRunRecord,
  caller: CodeCallRunCaller,
  runMs: number,
  correctedArguments: Record<string, unknown> | undefined,
): Promise<HeldPause> {
  const remainingSeconds = () => Math.ceil((Date.parse(pause.expiresAt) - Date.now()) / 1000);
  const token = await runs.claim(runId, caller, pause.id, claimSecondsOf(remainingSeconds(), runMs));
  if (!token) throw runNotPausedError(runId, 'being resumed or was cancelled');
  const free = () => runs.release(runId, caller, pause.id, token);
  // Tried twice: a claim that stays keeps the run from being resumed or cancelled until its pause is over
  const release = () =>
    free()
      .catch(free)
      .catch(() => undefined);
  try {
    const stored = await readPausedRun(runs, runId, caller);
    if (stored.pause.id !== pause.id) throw runNotPausedError(runId, 'already resumed by another request');
    if (!correctedArguments) return { run: stored, remainingSeconds, release };
    const run = { ...stored, pause: correctedPauseOf(stored.pause, correctedArguments) };
    if (!runs.fitsWhole(caller, run)) throw runCorrectionTooLargeError(runId);
    return { run, remainingSeconds, release };
  } catch (error: unknown) {
    await release();
    throw error;
  }
}

/** How long a claim holds: what is left of the pause, and the time the resumed run may take. */
function claimSecondsOf(remainingSeconds: number, runMs: number): number {
  return Math.max(1, remainingSeconds + Math.ceil(runMs / 1000));
}
