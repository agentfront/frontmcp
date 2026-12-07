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
 * A run a client signal stopped: it is not resumed. A new `codecall.execute` runs every call again, writes that
 * completed before the stop included, so the advice is to make them idempotent or check first, not to rerun as is.
 */
export function runStoppedForClientError(runId: string): PublicMcpError {
  return new PublicMcpError(
    `Run "${runId}" is not paused: it ended as tool_error because a tool needed the client (credentials or input), ` +
      'and such a run is not resumed. Running the script again with codecall.execute repeats every call, writes that ' +
      'completed before the stop included.',
    'RUN_NOT_PAUSED',
    409,
    undefined,
    {
      say:
        'Once the client has handled the request, run a script with codecall.execute whose writes are idempotent, ' +
        'or that checks whether each write is already done before it writes',
      tool: 'codecall.execute',
    },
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
  if (record.stoppedForClient) throw runStoppedForClientError(runId);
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
