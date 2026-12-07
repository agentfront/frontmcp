import { DEFAULT_IDEMPOTENCY_TTL_SECONDS, type ToolIdempotency } from '../../common/metadata/idempotency.metadata';
import { type IdempotencyClaim, type IdempotencyLedger } from './idempotency-ledger';

/** Seconds a running call holds its key when the tool sets no execution timeout. */
const DEFAULT_LEASE_SECONDS = 300;

export interface IdempotentCallInput {
  tool: { fullName: string; metadata: { idempotent?: ToolIdempotency; timeout?: { executeMs?: number } } };
  key: string | undefined;
  owner: () => string | undefined;
  arguments: unknown;
  serverTtlSeconds: number | undefined;
  ledger: () => Promise<IdempotencyLedger>;
}

/** Whether a returned value is an MCP result that reports a failure (`isError: true`): never stored. */
export function isFailedResult(output: unknown): boolean {
  return typeof output === 'object' && output !== null && Reflect.get(output, 'isError') === true;
}

/**
 * Claim the call's key on the ledger when the tool is `idempotent` and the call has a key and an owner; undefined
 * when there is nothing to claim. Rejects with a conflict or in-progress error the caller answers with.
 */
export async function claimIdempotentCall(input: IdempotentCallInput): Promise<IdempotencyClaim | undefined> {
  const { idempotent, timeout } = input.tool.metadata;
  if (!idempotent || !input.key) return undefined;
  const owner = input.owner();
  if (!owner) return undefined;
  const toolTtl = typeof idempotent === 'object' ? idempotent.ttl : undefined;
  const executeMs = timeout?.executeMs;
  const ledger = await input.ledger();
  return ledger.claim({
    tool: input.tool.fullName,
    owner,
    key: input.key,
    arguments: input.arguments,
    ttlSeconds: toolTtl ?? input.serverTtlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
    leaseSeconds: executeMs ? Math.ceil(executeMs / 1000) + 30 : DEFAULT_LEASE_SECONDS,
  });
}
