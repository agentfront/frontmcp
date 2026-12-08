import { DEFAULT_IDEMPOTENCY_TTL_SECONDS, type ToolIdempotency } from '../../common/metadata/idempotency.metadata';
import { InternalMcpError, InvalidOutputError, PublicMcpError, type AnswerableError } from '../../errors';
import { type IdempotencyClaim, type IdempotencyLedger } from './idempotency-ledger';

/** Seconds a running call holds its key, renewed while it runs, when the call has no execution timeout. */
const DEFAULT_LEASE_SECONDS = 300;

export interface IdempotentCallInput {
  tool: { fullName: string; metadata: { idempotent?: ToolIdempotency } };
  key: string | undefined;
  owner: () => string | undefined;
  arguments: unknown;
  serverTtlSeconds: number | undefined;
  /** The call's effective execution timeout: the tool's own, else the server's default; undefined for none. */
  timeoutMs: number | undefined;
  ledger: () => Promise<IdempotencyLedger>;
}

/** What an idempotent call keeps for its replays: the answer finalize sent, and for a UI tool the data its UI rendered. */
export interface IdempotentAnswer {
  answer: { _meta?: Record<string, unknown> };
  ui?: { data?: unknown };
}

/**
 * What an idempotent call kept for its key when the tool ran but the call failed after it (finalize refused its output,
 * or a hook or stage after `execute()` threw): the error the caller got, which a repeat gets without running the tool.
 */
export interface IdempotentRefusal {
  /** The error's code, as the caller read it. */
  refused: string;
  message?: string;
  statusCode?: number;
  isPublic?: boolean;
}

/** The refusal of an error a call answered with: its code, status and the message a client reads. */
export function idempotentRefusalOf(error: AnswerableError): IdempotentRefusal {
  return {
    refused: error.code,
    message: error.getPublicMessage(),
    statusCode: error.statusCode,
    isPublic: error.isPublic,
  };
}

/** The error a repeat of a refused call is answered with: the same code, and a public error's same message. */
export function idempotentRefusalError(refusal: IdempotentRefusal): Error {
  const { refused: code, message, statusCode, isPublic } = refusal;
  if (code === 'INVALID_OUTPUT') return new InvalidOutputError();
  if (isPublic && message !== undefined) return new PublicMcpError(message, code, statusCode);
  return new InternalMcpError('An earlier call with this idempotency key failed after the tool ran', code);
}

/** What the ledger keeps for a finished idempotent call. */
export type IdempotentRecord = IdempotentAnswer | IdempotentRefusal;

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
  const owner = input.owner();
  if (!owner) return undefined;
  const toolTtl = typeof idempotent === 'object' ? idempotent.ttl : undefined;
  const ledger = await input.ledger();
  return ledger.claim({
    tool: input.tool.fullName,
    owner,
    key: input.key,
    arguments: input.arguments,
    ttlSeconds: toolTtl ?? input.serverTtlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
    leaseSeconds: input.timeoutMs ? Math.ceil(input.timeoutMs / 1000) + 30 : DEFAULT_LEASE_SECONDS,
  });
}
