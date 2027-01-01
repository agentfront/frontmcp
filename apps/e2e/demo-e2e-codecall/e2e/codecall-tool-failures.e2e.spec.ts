/**
 * E2E: a script reads the message of a public error a tool passes to `this.fail()`, as an MCP client
 * calling the tool reads it, whether it catches the failure or asks for it with `throwOnError: false`. A signal the
 * user must handle (credentials required), raised as an error, is not a failure the script sees: it stops the run and
 * reaches the client unwrapped, as it passes through `this.callTool()` (#1704).
 */
import { expect, test } from '@frontmcp/testing';

interface CodeCallExecuteResult<T> {
  status: string;
  result?: T;
  error?: unknown;
}

test.describe('CodeCall tool failures E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-codecall/src/main.ts',
    project: 'demo-e2e-codecall',
    publicMode: true,
  });

  test('gives a script the message of a public error the tool passed to this.fail()', async ({ mcp }) => {
    const result = await mcp.tools.call('codecall.execute', {
      script: `
        const asked = await callTool('tickets-get', { id: 'T-9' }, { throwOnError: false });
        let caught;
        try {
          await callTool('tickets-get', { id: 'T-9' });
        } catch (error) {
          caught = error.message;
        }
        return { asked: asked.error, caught };
      `,
    });

    expect(result).toBeSuccessful();
    const run = result.json<CodeCallExecuteResult<{ asked: { code: string; message: string }; caught: string }>>();
    expect(run.status).toBe('ok');
    expect(run.result?.asked).toMatchObject({ code: 'EXECUTION', message: "There's no ticket T-9." });
    expect(run.result?.caught).toBe("There's no ticket T-9.");
  });

  test('reports the same message when the script does not catch the failure', async ({ mcp }) => {
    const result = await mcp.tools.call('codecall.execute', {
      script: `return await callTool('tickets-get', { id: 'T-9' });`,
    });

    const run = result.json<CodeCallExecuteResult<unknown>>();
    expect(run.status).toBe('tool_error');
    expect(run.error).toMatchObject({ toolName: 'tickets-get', message: "There's no ticket T-9." });
  });

  test('gives a script an error result the tool answers with, and goes on once it is caught', async ({ mcp }) => {
    const result = await mcp.tools.call('codecall.execute', {
      script: `
        const answers = [];
        for (const id of ['P-1', 'P-2']) {
          const { success, error } = await callTool('tickets-get', { id }, { throwOnError: false });
          answers.push(success ? 'found' : error.message);
        }
        return answers;
      `,
    });

    expect(result).toBeSuccessful();
    const run = result.json<CodeCallExecuteResult<string[]>>();
    expect(run).toMatchObject({
      status: 'ok',
      result: ['The tracker is for partners.', 'The tracker is for partners.'],
    });
  });

  test('answers the credentials signal of a called tool to the client, though the script catches it', async ({
    mcp,
  }) => {
    const result = await mcp.tools.call('codecall.execute', {
      script: `
        try {
          await callTool('tickets-sync', {});
        } catch (error) {
          return { caught: error.message };
        }
        return { caught: false };
      `,
    });

    expect(result).toBeError('TOOL_CREDENTIALS_REQUIRED');
  });
});
