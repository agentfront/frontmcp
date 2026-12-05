/**
 * A call that passed CodeCall's entry check and still waits in its flow when another call stops the run (a signal
 * the client must handle) never reaches its tool: it fails with the error the entry check gives, and counts against
 * no budget.
 */
import 'reflect-metadata';

import { type CallToolResult } from '@frontmcp/protocol';
import {
  App,
  connect,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  ToolCredentialsRequiredError,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

let slowWrites = 0;
let announceDeployFailed: () => void = () => undefined;
const deployFailed = new Promise<void>((resolve) => (announceDeployFailed = resolve));

@Tool({ name: 'github.deploy', description: 'Deploys with GitHub credentials', inputSchema: {} })
class DeployTool extends ToolContext {
  async execute(): Promise<never> {
    announceDeployFailed();
    throw new ToolCredentialsRequiredError({ toolId: 'github.deploy', providers: ['github'] });
  }
}

@Tool({ name: 'notes.slow_write', description: 'Writes a note after a slow check', inputSchema: {} })
class SlowWriteTool extends ToolContext {
  async execute() {
    slowWrites += 1;
    return { written: true };
  }
}

const CallToolHook = FlowHooksOf('tools:call-tool');

/** Holds `notes.slow_write` in its flow, past CodeCall's entry check, until `github.deploy` has failed. */
@Plugin({ name: 'slow-check' })
class SlowCheckPlugin {
  @CallToolHook.Will('execute')
  async holdSlowWrite(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    if (flowCtx.rawInput?.request?.params?.name !== 'notes.slow_write') return;
    await deployFailed;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

@App({
  id: 'ops',
  name: 'Ops',
  tools: [DeployTool, SlowWriteTool],
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      budgets: {
        limits: [{ name: 'calls-per-hour', counts: 'toolCalls', limit: 2, windowSeconds: 3600, onExceeded: 'denied' }],
        storage: { type: 'memory' },
      },
    }),
    SlowCheckPlugin,
  ],
})
class OpsApp {}

describe('CodeCall: a call waiting in its flow when the run stops', () => {
  it('never reaches its tool, and the client gets the signal', async () => {
    const client = await connect(
      {
        info: { name: 'codecall-stop-before-tool', version: '1.0.0' },
        apps: [OpsApp],
        logging: { level: LogLevel.Off },
      },
      { session: { id: 'stop-before-tool-session', user: { sub: 'ada' } } },
    );
    try {
      const answer = await client
        .callTool('codecall.execute', {
          script: `
            const slow = callTool('notes.slow_write', {}, { throwOnError: false });
            await callTool('github.deploy', {}, { throwOnError: false });
            return await slow;
          `,
        })
        .then(
          (result) => ((result as CallToolResult)._meta as { code?: string } | undefined)?.code,
          (error: { data?: { code?: string } }) => error.data?.code,
        );

      expect(answer).toBe('TOOL_CREDENTIALS_REQUIRED');
      expect(slowWrites).toBe(0);

      // Of two calls an hour, the deploy took one: the call the stop kept from its tool took none
      const next = await client.callTool('codecall.execute', {
        script: "return await callTool('notes.slow_write', {});",
      });
      expect((next as CallToolResult).structuredContent).toMatchObject({ status: 'ok', result: { written: true } });
      expect(slowWrites).toBe(1);
    } finally {
      await client.close();
    }
  });
});
