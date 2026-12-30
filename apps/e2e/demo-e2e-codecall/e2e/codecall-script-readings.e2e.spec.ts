/**
 * A script that the sandbox and CodeCall's checks would read differently, as after `<!--`, is refused before it runs,
 * with another way to write it; the same text in a string is an ordinary script.
 */
import { expect, test } from '@frontmcp/testing';

interface ExecuteResult {
  status: string;
  result?: unknown;
  error?: { message: string };
}

const HEAD = "let one = 1;\nlet two = 2;\nconst users = await callTool('users-list', {});\n";

test.describe('CodeCall scripts with <!--', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-codecall/src/main.ts',
    project: 'demo-e2e-codecall',
    publicMode: true,
  });

  test('refuses a script with two readings and says how to write it', async ({ mcp }) => {
    const answer = await mcp.tools.call('codecall:execute', { script: `${HEAD}const less = one <!--two;` });

    const { status, error } = answer.json<ExecuteResult>();
    expect(status).toBe('illegal_access');
    expect(error?.message).toContain('write a comment with //');
  });

  test('runs a script with <!-- in a string', async ({ mcp }) => {
    const answer = await mcp.tools.call('codecall:execute', { script: "return '<!-- draft -->';" });

    expect(answer.json<ExecuteResult>()).toMatchObject({ status: 'ok', result: '<!-- draft -->' });
  });
});
