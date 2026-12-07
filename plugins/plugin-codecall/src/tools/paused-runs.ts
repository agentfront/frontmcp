import { PublicMcpError } from '@frontmcp/sdk';

import { journalMetadataOf } from '../runs/run-journal';
import type { CodeCallPausedRunRecord, CodeCallRunCaller, CodeCallRunStore } from '../runs/run-record.store';

/** A run the caller cannot read: it expired, was never kept, or is another caller's. */
export function runNotFoundError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" was not found: it expired, was never kept, or belongs to another caller`,
    'RUN_NOT_FOUND',
    404,
  );
}

/** A run that is not paused, so it cannot be resumed or cancelled. */
export function runNotPausedError(runId: string, status: string): PublicMcpError {
  return new PublicMcpError(`Run "${runId}" is not paused: it is ${status}`, 'RUN_NOT_PAUSED', 409);
}

/**
 * A run a client signal stopped that could not pause: it is not resumed. Such a run's signal went out only because no
 * call with effects ran before it, so running the script again repeats reads only.
 */
export function runStoppedForClientError(runId: string, status: string): PublicMcpError {
  return new PublicMcpError(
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

/** A retry whose continuation names a run of another script, or another `allowedTools`: it is never run. */
export function runContinuationMismatchError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `This request continues run "${runId}", which ran another script or allowedTools: it is not run`,
    'RUN_DIVERGED',
    409,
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
  if (record.stoppedForClient) throw runStoppedForClientError(runId, record.status);
  throw runNotPausedError(runId, record.status);
}

/**
 * Claims the run's pause for this caller, once, and keeps the run `resuming`, so no later read takes it for paused. The
 * claim outlives the pause by `runMs`, the time the resumed run may take; a pause that expired meanwhile is not found.
 * A failure before the resumed run starts releases the claim and keeps the run paused, so it can be resumed again; so
 * does the function it returns, for a resumed run that ended before any call (its script review refused it, or failed).
 */
export async function claimPausedRun(
  runs: CodeCallRunStore,
  run: CodeCallPausedRunRecord,
  caller: CodeCallRunCaller,
  runMs: number,
): Promise<() => Promise<boolean>> {
  const remainingSeconds = () => Math.ceil((Date.parse(run.pause.expiresAt) - Date.now()) / 1000);
  const ttlSeconds = Math.max(1, remainingSeconds() + Math.ceil(runMs / 1000));
  const token = await runs.claim(run.runId, caller, run.pause.id, ttlSeconds);
  if (!token) throw runNotPausedError(run.runId, 'being resumed or was cancelled');
  const release = () => runs.release(run.runId, caller, run.pause.id, token).catch(() => undefined);
  const keepPaused = async (): Promise<boolean> => {
    try {
      if (remainingSeconds() < 1) return false;
      await runs.keep(caller, run, remainingSeconds());
      return true;
    } finally {
      await release();
    }
  };
  if (!(Date.parse(run.pause.expiresAt) > Date.now())) {
    await release();
    throw runNotFoundError(run.runId);
  }
  const resuming = { ...run, status: 'resuming' as const, journal: journalMetadataOf(run.journal), pause: undefined };
  try {
    await runs.keep(caller, { ...resuming, clock: undefined, random: undefined, outputs: undefined }, ttlSeconds);
  } catch (error: unknown) {
    await keepPaused().catch(() => undefined);
    throw error;
  }
  return keepPaused;
}
