import { DEFAULT_IDEMPOTENCY_TTL_SECONDS } from '../../../common/metadata/idempotency.metadata';
import { toMcpAnswer, URL_ELICITATION_REQUIRED, type McpAnswer } from '../../../errors/mcp-answer';
import { ToolNotFoundError } from '../../../errors/mcp.error';
import { ToolCredentialsRequiredError } from '../../../errors/tool-credentials-required.error';
import { type IdempotencyLedger, type IdempotentCall } from '../idempotency-ledger';
import {
  claimIdempotentCall,
  idempotentRefusalError,
  idempotentRefusalOf,
  type IdempotentCallInput,
} from '../idempotent-call';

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
    caller: () => ({ owner: 'user:alice', id: 'user:alice', isAnonymous: false }),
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

describe('a replayed refusal', () => {
  /** The answer the refusal of `error` replays with, once kept in a store as JSON. */
  function replayed(error: Parameters<typeof idempotentRefusalOf>[0], context: Parameters<typeof toMcpAnswer>[1]) {
    return toMcpAnswer(idempotentRefusalError(JSON.parse(JSON.stringify(idempotentRefusalOf(error)))), context);
  }

  /** An answer without what changes on every answer: its timestamp and the ids of its URL elicitations. */
  function stable(answer: McpAnswer): unknown {
    return JSON.parse(
      JSON.stringify(answer.outcome === 'protocol' ? answer.jsonRpc : answer.outcome === 'result' ? answer.result : {}),
      (key, value) => (key === 'timestamp' || key === 'elicitationId' ? undefined : value),
    );
  }

  it('answers with the JSON-RPC error of a refusal tools/call answers as a protocol error', () => {
    const error = new ToolNotFoundError('shop:charge');
    const context = { method: 'tools/call', isDevelopment: false };

    const answer = replayed(error, context);

    expect(answer.outcome).toBe('protocol');
    expect(stable(answer)).toEqual(stable(toMcpAnswer(error, context)));
  });

  it("asks a client that takes URL-mode elicitation to open the refusal's pages, with -32042", () => {
    const error = new ToolCredentialsRequiredError({
      toolId: 'shop:charge',
      providers: ['crm'],
      authUrl: 'https://server.example/connect/crm',
    });
    const context = { method: 'tools/call', isDevelopment: false, client: { urlElicitation: true } };

    const answer = replayed(error, context);

    expect(answer.outcome === 'protocol' && answer.jsonRpc.code).toBe(URL_ELICITATION_REQUIRED);
    expect(stable(answer)).toEqual(stable(toMcpAnswer(error, context)));
    const replayedError = idempotentRefusalError(idempotentRefusalOf(error)) as ToolCredentialsRequiredError;
    expect(replayedError.getPublicMessage()).toBe(error.getPublicMessage());
    expect([replayedError.getTelemetryMessage(), replayedError.message]).toEqual([
      error.getTelemetryMessage(),
      error.getTelemetryMessage(),
    ]);
    expect(replayedError.stack).not.toContain('https://server.example/connect/crm');
  });
});
