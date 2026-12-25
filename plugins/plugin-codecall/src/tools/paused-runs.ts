import { PublicMcpError } from '@frontmcp/sdk';

import { journalMetadataOf } from '../runs/run-journal';
import { correctedPauseOf, pausedAnswerOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunCaller, CodeCallRunStore } from '../runs/run-record.store';
import type { CodeCallRunRecord } from '../runs/run-record.types';
import type { CodeCallExecuteResult } from './execute.schema';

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

/** A run that `codecall.cancel`, or cancelling the request that ran it, ended: it is never resumed or continued. */
export function runCancelledError(runId: string): PublicMcpError {
  return new RunIsOverError(
    `Run "${runId}" was cancelled: it is not resumed, and nothing runs again`,
    'RUN_CANCELLED',
    410,
  );
}

/**
 * A run a client signal stopped that could not pause: it is not resumed. Such a run's signal went out only because no
 * call with effects ran before it, so running the script again repeats reads only.
 */
export function runStoppedForClientError(runId: string, status: string): PublicMcpError {
  return new RunIsOverError(
    `Run "${runId}" is not paused: it ended as ${status} because the client was asked for something (input, ` +
      'credentials or an approval), ' +
      'and the run could not be kept paused to wait for it. No call with effects ran before the stop, so running the ' +
      'script again repeats only reads.',
    'RUN_NOT_PAUSED',
    409,
    undefined,
    {
      say: 'Once the client has handled the request, run the script again with codecall.execute',
      tool: 'codecall.execute',
    },
  );
}

/**
 * A retry whose continuation names a pause the run is no longer at: another retry, or `codecall.resume`, continued it
 * first. The run is not run again for this one.
 */
export function runAlreadyContinuedError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" was already continued by another request: this retry is not run, so no call runs twice`,
    'RUN_NOT_PAUSED',
    409,
    undefined,
    { say: `Read the run's outcome with codecall.status`, tool: 'codecall.status' },
  );
}

/**
 * A retry of a request in which this call's run already ran, after a person's approval or with a call that has effects,
 * while another part of the request asked the client for something: it is not run again, so no call runs twice.
 */
export function runAlreadyEndedError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" was already answered in an earlier round of this request, after a person approved it or a call with ` +
      'effects ran, and there is no answer of it to give again: this retry does not run it again, so no call runs twice',
    'RUN_ALREADY_ENDED',
    409,
    undefined,
    {
      say: "Read the outcome of a script's run with codecall.status, and make the request's other calls in a request of their own",
      tool: 'codecall.status',
    },
  );
}

/**
 * A retry of a request of which a run is still at work, or was when an earlier round was answered and could not say
 * since how it ended: no call of the request runs, and once it ended the same request gets what it answered and goes
 * on.
 */
export function runStillRunningError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" was still running when an earlier round of this request was answered, and has not answered since: ` +
      'until it has, this call runs nothing, so no call runs twice',
    'RUN_STILL_RUNNING',
    409,
    undefined,
    {
      say: 'Send the same request again in a while: it gets what the run answered. codecall.status shows how the run of a script ended',
      tool: 'codecall.status',
    },
  );
}

/** What an answer adds when nobody was asked to approve a call, since the server could not keep what it answers. */
export const NOT_KEPT_REASON =
  'the server keeps as many answers of earlier calls as it may, so nobody was asked to approve it';

/**
 * A call that a server's own tool makes and a person has to approve, when what it answers could not be kept for a later
 * round of the request: `runs.maxRecordsPerOwner` requests of the caller keep answers or wait for one, or the memory
 * store is full. Nobody was asked.
 */
export function keptAnswersLimitError(): PublicMcpError {
  return new PublicMcpError(
    'The server keeps as many answers of earlier calls as it may, so it could not give the answer of this call to a ' +
      'later round of the request: nobody was asked to approve the call, and it did not run',
    'KEPT_ANSWERS_LIMIT',
    429,
    undefined,
    { say: 'Make the call in a request of its own, with codecall.invoke or codecall.execute' },
  );
}

/** A retry whose continuation names a run of another script, or another `allowedTools`: it is never run. */
export function runContinuationMismatchError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `This request continues run "${runId}", which ran another script or allowedTools: it is not run`,
    'RUN_DIVERGED',
    409,
  );
}

/**
 * A request whose link to a paused run could not be read or written, or whose run could not be claimed: storage failed,
 * so whether the request continues a run is unknown. Nothing ran; the same request can be sent again.
 */
export function runLookupFailedError(): PublicMcpError {
  return new PublicMcpError(
    'The run this request may continue could not be read: nothing was run, so no call runs twice',
    'RUN_LOOKUP_FAILED',
    503,
    undefined,
    { say: 'Send the same request again; a person who already approved it may be asked once more' },
  );
}

/** A request sent again with answers, on a server whose storage cannot tell that they count once (no conditional writes). */
export function approvalStorageUnsupportedError(): PublicMcpError {
  return new PublicMcpError(
    'This server cannot go on with a call whose request is sent again with answers: the storage of its approvals has ' +
      'no conditional writes, so nothing was run',
    'APPROVAL_STORAGE_UNSUPPORTED',
    501,
    undefined,
    { say: 'Sending the request again does not help; the server needs another storage for review or budgets' },
  );
}

/** A call that began after its request was answered with a question to the client, whose retry makes the call. */
export function requestAnsweredError(): PublicMcpError {
  return new PublicMcpError(
    'The request was answered with a question to the client before this call began: nothing was run, and the ' +
      "client's retry makes the call",
    'REQUEST_ANSWERED',
    409,
  );
}

/** Why it is not known what a request that repeats an earlier one was asked, or came to. */
export const UNVERIFIED_RETRY =
  'This request repeats an earlier one, but its requestState is missing or could not be verified';

/** What to do instead of a resume: were the run resumed later, it would make the paused call of a new script again. */
export const CANCEL_FIRST =
  'cancel this run with codecall.cancel before you send the calls that did not run in a new script';

/** What a refused resume adds when the server could not note its arguments, and so would not know them again. */
export const ARGUMENTS_NOT_NOTED =
  'the server could not note its arguments: send them again only with the "position" of the call they are for';

/** `error`, a refused resume's, with {@link ARGUMENTS_NOT_NOTED}; one without a public message is the store's. */
export function argumentsNotNotedError(runId: string, error: unknown): PublicMcpError {
  const { message, code, statusCode, remedy } =
    error instanceof PublicMcpError
      ? error
      : new PublicMcpError(`Run "${runId}" could not be read: nothing was run`, 'RUN_LOOKUP_FAILED', 503);
  return new PublicMcpError(`${message}, and ${ARGUMENTS_NOT_NOTED}`, code, statusCode, undefined, remedy);
}

/** The answer to a request that is not, or may not be, for the call the run is paused before as it is: nothing runs. */
export function notResumedAnswer({ runId, pause }: CodeCallPausedRunRecord, why: string): CodeCallExecuteResult {
  const { position, tool } = pause.call;
  return {
    status: 'denied',
    reason:
      `${why}; the run is paused before call ${position}, "${tool}". It was not resumed, and nothing ran now. Send ` +
      `codecall.resume with "position": ${position} and the arguments for that call, or without arguments to make it ` +
      `with those it has; otherwise ${CANCEL_FIRST}`,
    runId,
    paused: pausedAnswerOf(pause),
  };
}

/** Corrected arguments that would leave the paused run's record over `runs.maxRecordBytes`: the run stays as it was. */
export function runCorrectionTooLargeError(runId: string): PublicMcpError {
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
  if (record.status === 'cancelled') throw runCancelledError(runId);
  if (record.stoppedForClient) throw runStoppedForClientError(runId, record.status);
  if (record.status === 'resuming') throw runNotPausedError(runId, record.status);
  throw runEndedError(runId, record.status);
}

/**
 * The record of a run that is no longer paused: without the pause and what a resume replays, the results and arguments
 * of its calls and what its script read.
 */
export function unpausedRunOf(run: CodeCallPausedRunRecord): CodeCallRunRecord {
  const { pause: _pause, clock: _clock, random: _random, outputs: _outputs, ...rest } = run;
  return { ...rest, journal: journalMetadataOf(run.journal) };
}

/** A paused run whose pause this caller holds. */
interface HeldPause {
  /** The run as it is stored now, with the corrected arguments of the resume that holds the pause. */
  run: CodeCallPausedRunRecord;
  remainingSeconds: () => number;
  release: () => Promise<void>;
}

/** A claim on a paused run's pause: how long it holds, and how to give it back with the run kept paused. */
export interface PauseClaim extends Pick<HeldPause, 'run'> {
  /** Seconds the claim holds: what is left of the pause, and the time the resumed run may take. */
  ttlSeconds: number;
  /** Keeps the run paused at the pause, with the corrected arguments the resume sent, and releases the claim. */
  keepPaused: () => Promise<boolean>;
}

/**
 * Keeps the `correctedArguments` a resume sent in the run's pause, before anything is checked or asked about them, and
 * returns the run with them. It stays paused, and from then on makes the paused call with them only: also when that
 * resume is refused or fails, and a later one sends no arguments.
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
 * does the claim's `keepPaused`, for a resumed run that ended before any call ran (its script review refused it or
 * failed, or it diverged from the record). The pause it keeps holds `correctedArguments`, so a retry of the resume runs
 * the call as it was corrected; corrected arguments that would not let the pause be kept whole are refused, and leave it
 * as it was.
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
  const ttlSeconds = claimSecondsOf(remainingSeconds(), runMs);
  try {
    await runs.keep(caller, { ...unpausedRunOf(run), status: 'resuming' }, ttlSeconds);
  } catch (error: unknown) {
    await keepPaused().catch(() => undefined);
    throw error;
  }
  return { run, ttlSeconds, keepPaused };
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
  // Tried twice: a claim that stays refuses every other resume until it expires
  const giveUpClaim = () => runs.release(runId, caller, pause.id, token);
  const release = () =>
    giveUpClaim()
      .catch(giveUpClaim)
      .catch(() => undefined);
  try {
    const stored = await readPausedRun(runs, runId, caller);
    if (stored.pause.id !== pause.id) throw runAlreadyContinuedError(runId);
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
