/**
 * E2E: how the agent loop and the built-in model adapters treat what a model sends back.
 *
 * - `llm` takes a provider class as its token, resolved from the agent's own `providers`.
 * - A request that can't succeed (a 401) is not retried: the call fails at once, after one request.
 * - A final reply cut off at the token limit is still the answer, and the server logs a warning.
 * - A model that thinks (BC2-049): by default its `thinking` blocks go back with the tool results, and a request
 *   refused because of `temperature` is sent again without it. With `keepThinking: false` the blocks are dropped
 *   and the refusal fails the call, as in 1.x, with no warning. On the client the adapter builds from
 *   `@anthropic-ai/sdk` 1.x, whose API version refuses `temperature` on every model, it is never sent.
 *
 * The mock clients count their requests (the `model-calls` tool reads the counts); no real API is called.
 */
import { expect, test, type McpTestClient } from '@frontmcp/testing';

/** The server's output once `text` appears in it, or after `timeoutMs`. */
async function logsWith(server: { getLogs(): string[] }, text: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (!server.getLogs().join('\n').includes(text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return server.getLogs().join('\n');
}

test.describe('Model behavior E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-agent-adapters/src/main-model-behavior.ts',
    project: 'demo-e2e-agent-adapters',
    publicMode: true,
  });

  async function calls(mcp: McpTestClient): Promise<Record<string, number>> {
    const result = await mcp.tools.call('model-calls', {});
    return result.json<{ calls: Record<string, number> }>().calls;
  }

  test('runs an agent whose llm is a provider class token', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_class-token-agent', { query: 'hello' });

    expect(result).toBeSuccessful();
    expect(result.text()).toContain('answered by the provider class');
  });

  test('fails a call whose model answers 401 at once, after one request', async ({ mcp }) => {
    const startedAt = Date.now();
    const result = await mcp.tools.call('invoke_unauthorized-agent', { query: 'hello' });

    expect(result).toBeError();
    // Three retries would wait about 7 s of backoff first
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect((await calls(mcp))['unauthorized']).toBe(1);
  });

  test('answers with a reply cut off at the token limit, and logs a warning naming llm.maxTokens', async ({
    mcp,
    server,
  }) => {
    const result = await mcp.tools.call('invoke_truncated-agent', { query: 'why?' });

    expect(result).toBeSuccessful();
    expect(result.text()).toContain('The three causes are: first, the');
    const logs = await logsWith(server, 'cut off at its token limit');
    expect(logs).toContain('Agent truncated-agent');
    expect(logs).toContain('llm.maxTokens');
  });

  test.describe('a model that thinks', () => {
    test('by default sends its thinking blocks back first, unchanged, with the tool results', async ({ mcp }) => {
      const result = await mcp.tools.call('invoke_thinking-default-agent', { query: 'look it up' });

      expect(result).toBeSuccessful();
      expect(result.text()).toContain('thinking sent back: yes');
    });

    test('with keepThinking: false drops its thinking blocks, with no warning', async ({ mcp, server }) => {
      const result = await mcp.tools.call('invoke_thinking-off-agent', { query: 'look it up' });

      expect(result).toBeSuccessful();
      expect(result.text()).toContain('thinking sent back: no');
      expect(server.getLogs().join('\n')).not.toContain('keepThinking');
    });

    test('by default sends the request again without temperature, and leaves it out after', async ({ mcp }) => {
      const first = await mcp.tools.call('invoke_temperature-default-agent', { query: 'hello' });
      expect(first).toBeSuccessful();
      expect(first.text()).toContain('answered without temperature');
      expect((await calls(mcp))['temperature-default']).toBe(2);

      const second = await mcp.tools.call('invoke_temperature-default-agent', { query: 'again' });
      expect(second).toBeSuccessful();
      expect((await calls(mcp))['temperature-default']).toBe(3);
    });

    test('leaves temperature out of every request of the @anthropic-ai/sdk 1.x client it builds', async ({ mcp }) => {
      const result = await mcp.tools.call('invoke_anthropic-sdk-agent', { query: 'hello' });

      expect(result).toBeSuccessful();
      expect(result.text()).toContain('answered on API 2026-10-21 with the key in authorization');
      expect((await calls(mcp))['anthropic-sdk']).toBe(1);
    });

    test('with keepThinking: false fails a call whose temperature the model refuses, after one request', async ({
      mcp,
      server,
    }) => {
      const result = await mcp.tools.call('invoke_temperature-off-agent', { query: 'hello' });

      expect(result).toBeError();
      // A 400 is not retried
      expect((await calls(mcp))['temperature-off']).toBe(1);
      expect(server.getLogs().join('\n')).not.toContain('keepThinking');
    });
  });
});
