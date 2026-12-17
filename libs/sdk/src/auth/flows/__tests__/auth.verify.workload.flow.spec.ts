/** auth:verify refuses a WAG token whose registry entry is disabled or removed, as session verification does (#2035). */
import 'reflect-metadata';

import { JwksService } from '@frontmcp/auth';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { httpRequestInputSchema, type FlowMetadata, type ScopeEntry } from '../../../common';
import AuthVerifyFlow, { authVerifyOutputSchema } from '../auth.verify.flow';

const WAG_CLAIMS = {
  sub: 'wag:acme-agents:agent-7',
  gty: 'urn:ietf:params:oauth:grant-profile:wag',
  wag: { iss: 'https://wip.acme.example', sub: 'agent-7', entry: 'acme-agents' },
};

function verifyFlow(entryIsLive: boolean) {
  const scope = createMockScopeEntry({ auth: { mode: 'orchestrated' } as never });
  const auth = scope.auth as unknown as Record<string, jest.Mock>;
  auth['verifyGatewayToken'] = jest.fn().mockResolvedValue({ ok: true, sub: WAG_CLAIMS.sub, payload: WAG_CLAIMS });
  auth['isIssuedTokenLive'] = jest.fn().mockResolvedValue(entryIsLive);
  const input = createMockHttpRequest({
    method: 'POST',
    path: '/mcp',
    headers: { authorization: 'Bearer header.payload.signature' },
  });
  const metadata = {
    name: 'auth:verify',
    plan: { pre: ['parseInput', 'determineAuthMode', 'verifyToken'] },
    inputSchema: httpRequestInputSchema,
    outputSchema: authVerifyOutputSchema,
    access: 'public',
  } as unknown as FlowMetadata<'auth:verify'>;
  const deps = new Map<unknown, unknown>([[JwksService, {}]]);
  const flow = new AuthVerifyFlow(metadata, input as never, scope as ScopeEntry, jest.fn(), deps as never);
  return { flow, isIssuedTokenLive: auth['isIssuedTokenLive'] };
}

describe('auth:verify for a WAG token this server issued', () => {
  it('answers 401 once the entry the token names is disabled or removed', async () => {
    const { flow, isIssuedTokenLive } = verifyFlow(false);

    const { output } = await runFlowStages(flow, ['parseInput', 'determineAuthMode', 'verifyToken']);

    expect(isIssuedTokenLive).toHaveBeenCalledWith(WAG_CLAIMS);
    expect(output).toEqual({
      kind: 'unauthorized',
      wwwAuthenticateHeader: expect.stringContaining('invalid_token'),
      reason: 'The workload identity provider entry of this token was disabled or removed',
    });
  });

  it('lets the token through while its entry is live', async () => {
    const { flow } = verifyFlow(true);

    const { output, state } = await runFlowStages(flow, ['parseInput', 'determineAuthMode', 'verifyToken']);

    expect(output).toBeUndefined();
    expect(state?.user?.sub).toBe(WAG_CLAIMS.sub);
  });
});
