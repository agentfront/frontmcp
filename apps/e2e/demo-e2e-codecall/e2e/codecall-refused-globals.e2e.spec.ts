/**
 * CodeCall refuses a script that names `Reflect`, `Proxy` or `globalThis` before it runs, with its own message, also
 * on a server whose `vm.disabledBuiltins` and `vm.disabledGlobals` lists are empty; a script that names none of them
 * still runs.
 */
import { expect, test } from '@frontmcp/testing';

interface ExecuteResult {
  status: string;
  result?: unknown;
  error?: { message?: string };
}

/** Each server, with its message for `globalThis` (the default preset lists it in `vm.disabledGlobals`). */
const SERVERS = [
  ['the default preset', 'apps/e2e/demo-e2e-codecall/src/main.ts', 'globalThis is disabled by vm.disabledGlobals'],
  [
    'empty disabled lists',
    'apps/e2e/demo-e2e-codecall/src/main-open-lists.ts',
    'globalThis is not available in CodeCall scripts',
  ],
] as const;

for (const [setup, server, globalThisMessage] of SERVERS) {
  test.describe(`CodeCall and Reflect, Proxy or globalThis, with ${setup}`, () => {
    test.use({ server, project: 'demo-e2e-codecall', publicMode: true });

    test('refuses a script that names Reflect', async ({ mcp }) => {
      const result = await mcp.tools.call('codecall.execute', {
        script: "const users = await callTool('users-list', {});\nreturn Reflect.ownKeys(users);",
      });

      expect(result).toBeSuccessful();
      const execResult = result.json<ExecuteResult>();
      expect(execResult.status).toBe('illegal_access');
      expect(execResult.error?.message).toBe(
        'AgentScript validation failed:\nDISALLOWED_IDENTIFIER (line 2): Reflect is not available in CodeCall scripts; ' +
          'use Object.keys(value) and value[key]',
      );
    });

    test('refuses a script that names Proxy', async ({ mcp }) => {
      const result = await mcp.tools.call('codecall.execute', {
        script: 'const wrapped = new Proxy({}, {});\nreturn 1;',
      });

      const execResult = result.json<ExecuteResult>();
      expect(execResult.status).toBe('illegal_access');
      expect(execResult.error?.message).toContain('Proxy is not available in CodeCall scripts');
    });

    test('refuses a script that names globalThis', async ({ mcp }) => {
      const result = await mcp.tools.call('codecall.execute', { script: "return globalThis['JSON'];" });

      const execResult = result.json<ExecuteResult>();
      expect(execResult.status).toBe('illegal_access');
      expect(execResult.error?.message).toContain(globalThisMessage);
    });

    test('still runs a script that names none of them', async ({ mcp }) => {
      const result = await mcp.tools.call('codecall.execute', {
        script: "const users = await callTool('users-list', {});\nreturn Object.keys(users);",
      });

      expect(result).toBeSuccessful();
      expect(result.json<ExecuteResult>()).toMatchObject({ status: 'ok', result: ['users', 'count'] });
    });
  });
}
