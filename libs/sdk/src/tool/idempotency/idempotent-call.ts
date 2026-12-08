import { DEFAULT_IDEMPOTENCY_TTL_SECONDS, type ToolIdempotency } from '../../common/metadata/idempotency.metadata';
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

/** What an idempotent call kept for its key when the tool ran but finalize refused its output: a repeat is refused so. */
export interface IdempotentRefusal {
  refused: 'INVALID_OUTPUT';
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
