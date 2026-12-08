/**
 * E2E: a production server gets a server-wide limit per caller by default (#1633, BC2-027): 20 tool calls at once,
 * past which a call is refused with CONCURRENCY_LIMIT. `throttle: { enabled: false }` turns it off, and a development
 * server has none.
 */
import { expect, test, type McpTestClient } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const PROJECT = 'demo-e2e-secure-defaults';
const PRODUCTION = { NODE_ENV: 'production', MCP_SESSION_SECRET: 'secure-defaults-e2e-session-secret-0123456789' };
const CALLS_AT_ONCE = 25;

async function callAtOnce(mcp: McpTestClient): Promise<{ succeeded: number; refusedCodes: unknown[] }> {
  const results = await Promise.all(
    Array.from({ length: CALLS_AT_ONCE }, () => mcp.tools.call('slow', { delayMs: 1_500 })),
  );
  const refused = results.filter((result) => result.isError);
  return {
    succeeded: results.length - refused.length,
    refusedCodes: refused.map((result) => (result.raw._meta as { code?: unknown } | undefined)?.code),
  };
}

test.describe('a production server with no throttle', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: PRODUCTION });

  test('runs 20 calls of one caller at once and refuses the rest with CONCURRENCY_LIMIT', async ({ mcp }) => {
    const { succeeded, refusedCodes } = await callAtOnce(mcp);

    expect(succeeded).toBe(20);
    expect(refusedCodes).toEqual(Array(CALLS_AT_ONCE - 20).fill('CONCURRENCY_LIMIT'));
  });
});

test.describe('a production server with throttle: { enabled: false }', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { ...PRODUCTION, THROTTLE_OFF: 'true' } });

  test('runs every call', async ({ mcp }) => {
    expect((await callAtOnce(mcp)).succeeded).toBe(CALLS_AT_ONCE);
  });
});

test.describe('a development server with no throttle', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { NODE_ENV: 'development' } });

  test('runs every call', async ({ mcp }) => {
    expect((await callAtOnce(mcp)).succeeded).toBe(CALLS_AT_ONCE);
  });
});
