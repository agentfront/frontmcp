/**
 * E2E: `cacheStrategy: 'session'` keeps an answer for every request of a session.
 *
 * The `session-cache` app's adapter answers every flag and counts how often it is asked; its tool reads a
 * flag through `this.featureFlags` and returns that count. Two calls in one session ask the adapter once; a
 * new session asks it again.
 */
import { expect, test } from '@frontmcp/testing';

const evaluationsOf = (result: { raw: { content?: Array<{ type: string; text?: string }> } }): number => {
  const text = result.raw.content?.find((part) => part.type === 'text')?.text ?? '{}';
  return (JSON.parse(text) as { evaluations: number }).evaluations;
};

test.describe('Feature flag session cache E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-feature-flags/src/session-cache.main.ts',
    project: 'demo-e2e-feature-flags',
    publicMode: true,
  });

  test('asks the adapter once for the requests of one session, and again for a new session', async ({
    mcp,
    server,
  }) => {
    const first = await mcp.tools.call('session-cached-flag', {});
    const second = await mcp.tools.call('session-cached-flag', {});

    expect(first).toBeSuccessful();
    expect(first).toHaveTextContent('"enabled":true');
    expect(evaluationsOf(second)).toBe(evaluationsOf(first));

    const other = await server.createClient();
    try {
      const fromOther = await other.tools.call('session-cached-flag', {});
      expect(evaluationsOf(fromOther)).toBe(evaluationsOf(first) + 1);
    } finally {
      await other.disconnect();
    }
  });
});
