import type { ReviewDecision } from '@enclave-vm/core/worker';

import type { ResultOwner } from '@frontmcp/plugin-result-handles';
import type { Reference } from '@frontmcp/sdk';

import type { CodeCallExecuteResult } from '../tools/execute.schema';
import type { CodeCallRunStore } from './run-record.store';

/** How a run ended: the `status` of its `codecall.execute` result. */
export type CodeCallRunStatus = CodeCallExecuteResult['status'];

/**
 * A run record's status: how the run ended, or `paused` before a call that did not run, `resuming` once a resume
 * claimed it, or `cancelled` by `codecall.cancel` while paused, or by cancelling the request that ran it.
 */
export type CodeCallRunRecordStatus = CodeCallRunStatus | 'paused' | 'resuming' | 'cancelled';

/** How a tool call ended; `unfinished` when the run ended while the call was still running. */
export type CodeCallCallOutcome = 'success' | 'failure' | 'unfinished';

/**
 * Where a failed call failed: `access` (policy, not found, or a hook's refusal before the tool), `input`, `limit` (rate
 * or quota), `execute` (the tool, or it may have run), `result` (its tool ran, and its result was refused), or `review`
 * (a call-phase decision of the review or a budget, before the call reached the tool handler).
 */
export type CodeCallCallPhase = 'access' | 'input' | 'limit' | 'execute' | 'result' | 'review';

/** A call-phase decision that refused a call: the review's, or a budget's, in the review's shape. */
export type CodeCallCallDecision = Exclude<ReviewDecision, { decision: 'allow' }>;

/** A call CodeCall answers itself under a reserved name: `keep(name, value)` or `recall(name)`, never a tool call. */
export type CodeCallKeptValueCallKind = 'keep' | 'recall';

/** A failed call's error as the script got it, kept to replay the call. */
export interface CodeCallScriptError {
  name?: string;
  code?: string;
  message: string;
}

/** One tool call of a run. */
export interface CodeCallJournalEntry {
  /** The call's place in the run, from 1: the order in which calls reached the host (Enclave's `callIndex` + 1). */
  position: number;
  tool: string;
  /** The full name of the tool `tool` reached, kept only in the record of a run that can be replayed. */
  fullName?: string;
  /**
   * The arguments of a call of a tool with `authorities`, which judge the caller again before its result is replayed:
   * kept only in the record of a run that can be replayed.
   */
  arguments?: Record<string, unknown>;
  /** Set for `keep` and `recall`, which are not tool calls: no tool runs, and no budget counts them. */
  kind?: CodeCallKeptValueCallKind;
  /** The name a `keep` kept or a `recall` read. */
  name?: string;
  /** SHA-256 (hex) of the arguments' canonical JSON. */
  argumentsHash: string;
  outcome: CodeCallCallOutcome;
  /** Set for a failed call. */
  phase?: CodeCallCallPhase;
  durationMs: number;
  /** UTF-8 bytes of the result's JSON, for a call that succeeded. */
  resultBytes?: number;
  /** The result itself, kept only in the record of a run that can be replayed. */
  result?: unknown;
  /** The error the script got for a failed call, kept only in the record of a run that can be replayed. */
  error?: CodeCallScriptError;
  /** The call-phase decision that refused the call (`phase: 'review'`), only with `runs.resume`. */
  decision?: CodeCallCallDecision;
  /** When the call reached the host, in ms after the run started, on its timeline without pauses: in a paused record. */
  arrivedAtMs?: number;
}

/** The call a paused run stopped before: it did not reach its tool. */
export interface CodeCallPendingCall {
  position: number;
  tool: string;
  /** SHA-256 (hex) of the arguments the script passed. */
  argumentsHash: string;
  /** When the call first reached the host, in ms after the run started, on its timeline without pauses. */
  arrivedAtMs?: number;
}

/** What a paused run keeps to be resumed. */
export interface CodeCallRunPause {
  /** A random id of this pause: a resume claims it once. */
  id: string;
  call: CodeCallPendingCall;
  /** The status the run answered when it paused (`needs_approval`, `tool_error`, ...). */
  answer: CodeCallRunStatus;
  /** ISO 8601: when the paused run stops waiting and is forgotten. */
  expiresAt: string;
  /** The script, run again to resume; its SHA-256 is the record's `scriptHash`. */
  script: string;
  /** The script's own `allowedTools`, which narrow the resumed run too. */
  allowedTools?: string[];
  /**
   * The corrected arguments a resume sent for the paused call, when the run paused at that same call again, or was kept
   * paused there because it ended before any call.
   */
  arguments?: Record<string, unknown>;
  /** Its replay needs an Enclave that judges replayed calls by their recorded times (2.21.1 and later). */
  needsReplayedCalls?: boolean;
  /**
   * Set when a client signal stopped the run at `call` (input, credentials, a capability): the code of the signal that
   * went out. The call ran and is run again, live, by the retry or `codecall.resume`.
   */
  client?: { code: string };
  /**
   * The position of the call that the corrected arguments of each `codecall.resume` of the run were first sent for, by
   * their SHA-256 (hex). Sent again without a `position`, they are taken for that call, never for another one.
   */
  sentArguments?: Record<string, number>;
  /** The ids of approvals a person gave the run that no call it recorded spent: the resumed run has them. */
  approvals?: string[];
  /** How often a person gave the run each approval so far, by id: the resumed run asks for the next one, not again. */
  timesApproved?: Record<string, number>;
}

/**
 * What links a client's retry to the run its signal stopped: the run, and the pause the retry continues. Without
 * `pauseId` the run could not pause, and the retry runs the script again under the same run id, so its calls' input
 * and idempotency keys stay the same.
 */
export interface CodeCallRunContinuation {
  runId: string;
  pauseId?: string;
}

/**
 * A continuation as a client's retry carries it: `ended` marks a run that is not run again, because it answered in an
 * earlier round of the request, after a person's approval or a call with effects; `running`, that it was still at work
 * when that round was answered, and `outcome` the id under which that round keeps how the run ended, which no other
 * round has. `round` names the round the retry starts, of a run that did not pause, and `until` the time (epoch ms) up
 * to which the round's answers count; `asked` is the call, as `callKeyOf` names it, a person is asked to approve.
 * `argumentsHash` is that of the corrected arguments the pause had for its call when the client was asked: the answers
 * are about the call with those.
 */
export interface CarriedRunContinuation extends CodeCallRunContinuation {
  argumentsHash?: string;
  ended?: true;
  running?: true;
  outcome?: string;
  round?: string;
  until?: number;
  asked?: string;
}

/** What one `codecall.execute` did, kept for its owner until `runs.ttlSeconds` runs out. */
export interface CodeCallRunRecord {
  runId: string;
  /** Who may read it: the session and the authenticated caller it ran for, as result handles bind theirs. */
  owner: ResultOwner;
  /** SHA-256 (hex) of the script. */
  scriptHash: string;
  status: CodeCallRunRecordStatus;
  /** ISO 8601: when the run first started; a resumed run keeps it. */
  startedAt: string;
  /** ISO 8601. */
  endedAt: string;
  /** The review stage's decision; `null` while no review stage runs. */
  reviewDecision: string | null;
  /** UTF-8 bytes of the return value's JSON, for a run that returned. */
  resultBytes?: number;
  journal: CodeCallJournalEntry[];
  /** Journal entries left out because the record reached `runs.maxRecordBytes`. */
  omittedEntries?: number;
  /** What the script's `Date` read, in order, kept only in the record of a run that can be replayed. */
  clock?: number[];
  /** What the script's `Math.random()` returned, in order, kept only in the record of a run that can be replayed. */
  random?: number[];
  /** How many lines of output (console, `mcpLog`, `mcpNotify`) the script wrote, which a replay does not write again. */
  outputs?: number;
  /** Set while the run is `paused`: the journal holds the calls before `pause.call`. */
  pause?: CodeCallRunPause;
  /**
   * Set when a client signal (credentials, client input) a call failed with stopped a run that could not pause: no call
   * with effects ran before it, and the retry runs the script again.
   */
  stoppedForClient?: true;
}

/** The store of run records: `this.get(CodeCallRunStoreToken)`, registered while `runs.enabled` is true. */
export const CodeCallRunStoreToken = Symbol('plugin:codecall:runs') as Reference<CodeCallRunStore>;
