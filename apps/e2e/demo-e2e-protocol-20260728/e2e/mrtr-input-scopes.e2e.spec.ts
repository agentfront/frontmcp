/**
 * Input scopes over HTTP (protocol 2026-07-28): a tool that runs two eliciting calls at once runs each in an input
 * scope of its own, so the client gets one question per call under keys of its own, and the retry hands each call its
 * own answer.
 */
import { expect, test } from '@frontmcp/testing';

import { mcpStatelessFetch, type InputRequest } from './helpers/mcp-stateless-client';

const CONFIRM_BOTH = {
  method: 'tools/call' as const,
  params: { name: 'confirm-both', arguments: { first: 'deploy', second: 'notify' } },
  clientCapabilities: { elicitation: { form: {} } },
};

test.describe('protocol 2026-07-28 — input scopes', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main.ts',
    project: 'demo-e2e-protocol-20260728',
    publicMode: true,
  });

  test('asks one question per scope, and the retry hands each call its own answer', async ({ server }) => {
    const asked = (await mcpStatelessFetch(server.info.baseUrl, { ...CONFIRM_BOTH, id: 1 })).json().result;

    expect(asked.resultType).toBe('input_required');
    const requests = asked.inputRequests as Record<string, InputRequest>;
    expect(Object.keys(requests).sort()).toEqual([
      'first/tool:confirm:1/elicitation-1',
      'second/tool:confirm:1/elicitation-1',
    ]);
    expect(requests['first/tool:confirm:1/elicitation-1'].params.message).toContain('deploy');
    expect(requests['second/tool:confirm:1/elicitation-1'].params.message).toContain('notify');

    const answered = await mcpStatelessFetch(server.info.baseUrl, {
      ...CONFIRM_BOTH,
      id: 2,
      params: {
        ...CONFIRM_BOTH.params,
        inputResponses: {
          'second/tool:confirm:1/elicitation-1': { action: 'decline' },
          'first/tool:confirm:1/elicitation-1': { action: 'accept', content: { confirmed: true } },
        },
        requestState: asked.requestState,
      },
    });

    const { result } = answered.json();
    expect(result.resultType).toBe('complete');
    expect(result.structuredContent).toMatchObject({
      first: { structuredContent: { action: 'deploy', confirmed: true } },
      second: { structuredContent: { action: 'notify', confirmed: false } },
    });
  });
});
