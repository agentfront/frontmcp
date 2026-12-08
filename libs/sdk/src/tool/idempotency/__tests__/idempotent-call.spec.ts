import { DEFAULT_IDEMPOTENCY_TTL_SECONDS } from '../../../common/metadata/idempotency.metadata';
import { type IdempotencyLedger, type IdempotentCall } from '../idempotency-ledger';
import { claimIdempotentCall, type IdempotentCallInput } from '../idempotent-call';

function leaseOf(timeoutMs: number | undefined): Promise<number> {
  let claimed: IdempotentCall | undefined;
  const ledger = {
    claim: async (call: IdempotentCall) => {
      claimed = call;
      return { replay: true, output: null };
    },
  } as unknown as IdempotencyLedger;
  const input: IdempotentCallInput = {
    tool: { fullName: 'payments:charge', metadata: { idempotent: true } },
    key: 'order-1',
    owner: () => 'user:alice',
    arguments: {},
    serverTtlSeconds: undefined,
    timeoutMs,
    ledger: async () => ledger,
  };
  return claimIdempotentCall(input).then(() => {
    if (!claimed) throw new Error('nothing was claimed');
    expect(claimed.ttlSeconds).toBe(DEFAULT_IDEMPOTENCY_TTL_SECONDS);
    return claimed.leaseSeconds;
  });
}

describe('claimIdempotentCall', () => {
  it("holds the key for the call's effective execution timeout and 30 seconds more", async () => {
    expect(await leaseOf(600_000)).toBe(630);
    expect(await leaseOf(1_500)).toBe(32);
  });

  it('holds the key for 300 seconds, renewed while it runs, when the call has no timeout', async () => {
    expect(await leaseOf(undefined)).toBe(300);
  });
});
