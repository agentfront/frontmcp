import { DEFAULT_IDEMPOTENCY_TTL_SECONDS, type ToolIdempotency } from '../../common/metadata/idempotency.metadata';
import {
  jsonRpcCodeOf,
  McpError,
  type AnswerableError,
  type ErrorOutcome,
  type ErrorRemedy,
  type UrlElicitation,
} from '../../errors/mcp.error';
import { type IdempotencyCaller } from './idempotency-key';
import { type IdempotencyClaim, type IdempotencyLedger } from './idempotency-ledger';

/** Seconds a running call holds its key, renewed while it runs, when the call has no execution timeout. */
const DEFAULT_LEASE_SECONDS = 300;

export interface IdempotentCallInput {
  tool: { fullName: string; metadata: { idempotent?: ToolIdempotency } };
  key: string | undefined;
  caller: () => IdempotencyCaller | undefined;
  arguments: unknown;
  serverTtlSeconds: number | undefined;
  /** The call's effective execution timeout: the tool's own, else the server's default; undefined for none. */
  timeoutMs: number | undefined;
  ledger: () => Promise<IdempotencyLedger>;
}

/** What an idempotent call keeps for its replays: the answer finalize sent, and for a UI tool the data its UI rendered. */
export interface IdempotentAnswer {
  answer: { _meta?: Record<string, unknown> };
  ui?: UiData;
}

/** What a tool's UI renders, and whether the tool wrote the answer's `content` itself. */
export interface UiData {
  data?: unknown;
  hasOwnContent?: boolean;
}

/**
 * What an idempotent call kept for its key when the tool ran but the call failed after it (finalize refused its output,
 * or a hook or stage after `execute()` threw): the answer the caller got, which a repeat gets without running the tool.
 */
export interface IdempotentRefusal {
  /** The error's code, as the caller read it. */
  refused: string;
  /** The message the caller read. */
  message?: string;
  /** The message spans and request logs record, when it is not that one (it leaves out a connect link). */
  telemetryMessage?: string;
  statusCode?: number;
  isPublic?: boolean;
  errorId?: string;
  /** How `tools/call` answered it: an `isError` result, or a JSON-RPC error with `jsonRpcCode`. */
  outcome?: ErrorOutcome;
  jsonRpcCode?: number;
  /** The error's public data, in the answer's `_meta` or `data`. */
  data?: Record<string, unknown>;
  remedy?: ErrorRemedy;
  /** The pages the user must open, which a client that takes URL-mode elicitation is asked to open. */
  urlElicitations?: UrlElicitation[];
  /** The error a `-32042` answer shows next to those pages, when it is another one. */
  urlElicitationError?: IdempotentRefusal;
}

/**
 * What an idempotent call keeps for its key while it waits for the client's input (an input request under protocol
 * 2026-07-28, or an elicitation fallback): the output `execute()` returned, when it returned. The call that brings the
 * input resumes from it, holding the key: a tool that returned never runs again.
 */
export interface IdempotentCheckpoint {
  awaitingInput: IdempotentExecution;
}

/** How far a call got: the output `execute()` returned, once it returned; a running call keeps it too. */
export interface IdempotentExecution {
  /** `inputCounts`: the input requests counted when `execute()` returned, so a resumed call numbers its own the same. */
  executed?: { output: unknown; inputCounts?: Record<string, Record<string, number>> };
}

/** Whether a kept record is a checkpoint a call resumes from. */
export function isIdempotentCheckpoint(record: unknown): record is IdempotentCheckpoint {
  return typeof record === 'object' && record !== null && 'awaitingInput' in record;
}

/** The refusal of an error a call answered with: everything its answer is built from. */
export function idempotentRefusalOf(error: AnswerableError): IdempotentRefusal {
  const data = typeof error.publicData === 'function' ? error.publicData() : {};
  const pages = typeof error.urlElicitations === 'function' ? error.urlElicitations() : [];
  const shown = typeof error.urlElicitationError === 'function' ? error.urlElicitationError() : error;
  const message = error.getPublicMessage();
  const { getTelemetryMessage } = error as { getTelemetryMessage?: () => string };
  const telemetryMessage = typeof getTelemetryMessage === 'function' ? getTelemetryMessage.call(error) : message;
  return {
    refused: error.code,
    message,
    ...(telemetryMessage !== message && { telemetryMessage }),
    statusCode: error.statusCode,
    isPublic: error.isPublic,
    errorId: error.errorId,
    outcome: error.outcome ?? 'result',
    jsonRpcCode: jsonRpcCodeOf(error),
    ...(Object.keys(data).length > 0 && { data }),
    ...(error.isPublic && error.remedy && { remedy: error.remedy }),
    ...(pages.length > 0 && { urlElicitations: pages }),
    ...(shown !== error && { urlElicitationError: idempotentRefusalOf(shown) }),
  };
}

/** A refusal replayed: it answers as the error the caller first got did. */
class IdempotentRefusalError extends McpError {
  readonly isPublic: boolean;
  readonly statusCode: number;
  readonly code: string;
  override readonly outcome: ErrorOutcome;
  readonly mcpErrorCode?: number;
  readonly remedy?: ErrorRemedy;

  constructor(private readonly refusal: IdempotentRefusal) {
    // The message begins the stack, which spans record: a connect link is only in the public one
    super(
      refusal.telemetryMessage ??
        refusal.message ??
        'An earlier call with this idempotency key failed after the tool ran',
      refusal.errorId,
    );
    this.code = refusal.refused;
    this.isPublic = refusal.isPublic === true;
    this.statusCode = refusal.statusCode ?? 500;
    this.outcome = refusal.outcome ?? 'result';
    this.mcpErrorCode = refusal.jsonRpcCode;
    this.remedy = refusal.remedy;
  }

  getPublicMessage(): string {
    return this.refusal.message ?? this.message;
  }

  override getTelemetryMessage(): string {
    return this.message;
  }

  override publicData(): Record<string, unknown> {
    return { ...this.refusal.data };
  }

  urlElicitations(): UrlElicitation[] {
    return this.refusal.urlElicitations ?? [];
  }

  urlElicitationError(): AnswerableError {
    const shown = this.refusal.urlElicitationError;
    return shown ? new IdempotentRefusalError(shown) : this;
  }
}

/** The error a repeat of a refused call is answered with: the answer the caller first got. */
export function idempotentRefusalError(refusal: IdempotentRefusal): Error {
  return new IdempotentRefusalError(refusal);
}

/** What the ledger keeps for an idempotent call: its answer, its refusal, or the checkpoint it waits for input at. */
export type IdempotentRecord = IdempotentAnswer | IdempotentRefusal | IdempotentCheckpoint;

/** Whether a returned value is an MCP result that reports a failure (`isError: true`): never stored. */
export function isFailedResult(output: unknown): boolean {
  return typeof output === 'object' && output !== null && Reflect.get(output, 'isError') === true;
}

/**
 * Claim the call's key on the ledger when the tool is `idempotent` and the call has a key and an owner; undefined
 * when there is nothing to claim. Rejects with a conflict or in-progress error the caller answers with.
 */
export async function claimIdempotentCall(input: IdempotentCallInput): Promise<IdempotencyClaim | undefined> {
  const { idempotent } = input.tool.metadata;
  if (!idempotent || !input.key) return undefined;
  const caller = input.caller();
  if (!caller) return undefined;
  const toolTtl = typeof idempotent === 'object' ? idempotent.ttl : undefined;
  const ledger = await input.ledger();
  return ledger.claim({
    tool: input.tool.fullName,
    owner: caller.owner,
    caller,
    key: input.key,
    arguments: input.arguments,
    ttlSeconds: toolTtl ?? input.serverTtlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
    leaseSeconds: input.timeoutMs ? Math.ceil(input.timeoutMs / 1000) + 30 : DEFAULT_LEASE_SECONDS,
    resumable: isIdempotentCheckpoint,
  });
}
