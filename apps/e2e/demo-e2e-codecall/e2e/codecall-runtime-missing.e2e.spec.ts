/**
 * E2E: a server whose build left out the package of the default script runtime, as a Next.js build does, says so in its
 * log when it starts, and still searches and calls tools. Without the log the first script was the first sign.
 */
import * as path from 'node:path';

import { expect, test } from '@frontmcp/testing';

const PROBLEM = /could not load @enclave-vm\/core, so codecall\.execute runs no scripts.*vm\.runtime: 'interpreter'/;
const NODE_OPTIONS = `--require ${path.join(__dirname, 'fixtures/without-enclave.cjs')}`;

for (const [place, env] of [
  ['a server of its own', {}],
  ['serverless', { VERCEL: '1' }],
] as const) {
  test.describe(`CodeCall without the package of its runtime, on ${place}`, () => {
    test.use({
      server: 'apps/e2e/demo-e2e-codecall/src/main-open-lists.ts',
      project: 'demo-e2e-codecall',
      publicMode: true,
      env: { NODE_OPTIONS, ...env },
    });

    test('says so when it starts, and only scripts fail', async ({ mcp, server }) => {
      expect(server.getLogs().join('\n')).toMatch(PROBLEM);

      const found = await mcp.tools.call('codecall.search', { queries: ['list users'] });
      const called = await mcp.tools.call('codecall.invoke', { tool: 'users-list', input: {} });
      const ran = await mcp.tools.call('codecall.execute', { script: "return await callTool('users-list', {});" });

      expect(found).toBeSuccessful();
      expect(called).toBeSuccessful();
      expect(JSON.stringify(ran.raw)).toMatch(PROBLEM);
    });
  });
}
