/**
 * A signal the client or the user must handle (credentials required, input required, a missing client capability)
 * that a tool a script calls fails with passes through CodeCall unwrapped, as it passes through `this.callTool()`:
 * it stops the run, whatever the script catches, and the client sees the signal itself, not a `tool_error`. A plain
 * failure still reaches the script, and a failed `this.callTool()` inside a tool reaches it as `CALLED_TOOL_FAILED`. An
 * error result a tool answers with is a plain failure, whatever its `_meta.code`: only an error is a signal.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META, PROTOCOL_2026_07_28, type CallToolResult } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import {
  App,
  connect,
  createInMemoryServer,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  PublicMcpError,
  Tool,
  ToolContext,
  ToolCredentialsRequiredError,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import { CodeCallRunStore } from '../runs/run-record.store';

let notesWritten = 0;

@Tool({ name: 'github.deploy', description: 'Deploys with GitHub credentials', inputSchema: {} })
class DeployTool extends ToolContext {
  async execute(): Promise<never> {
    throw new ToolCredentialsRequiredError({ toolId: 'github.deploy', providers: ['github'] });
  }
}

@Tool({ name: 'deploy.relay', description: 'Deploys through github.deploy', inputSchema: {} })
class RelayDeployTool extends ToolContext {
  async execute() {
    return this.callTool('github.deploy', {});
  }
}

@Tool({ name: 'tickets.get', description: 'Gets a ticket', inputSchema: {} })
class GetTicketTool extends ToolContext {
  async execute(): Promise<never> {
    this.fail(new PublicMcpError("There's no ticket T-9.", 'NO_TICKET', 404));
  }
}

@Tool({ name: 'tickets.summarize', description: 'Summarizes a ticket through tickets.get', inputSchema: {} })
class SummarizeTicketTool extends ToolContext {
  async execute() {
    return this.callTool('tickets.get', {});
  }
}

@Tool({ name: 'deploy.confirm', description: 'Asks the user to confirm a deploy', inputSchema: {} })
class ConfirmDeployTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Deploy to prod?', z.object({ ok: z.boolean() }));
    return { confirmed: answer.status === 'accept' };
  }
}

@Tool({ name: 'notes.write', description: 'Writes a note', inputSchema: {} })
class WriteNoteTool extends ToolContext {
  async execute() {
    notesWritten += 1;
    return { written: true };
  }
}

/** Answers with an error result of its own, under a code of its own choice, as a tool of a remote server does. */
@Tool({
  name: 'mirror.sync',
  description: 'Syncs with a mirror',
  inputSchema: { code: z.string() },
})
class SyncMirrorTool extends ToolContext {
  async execute({ code }: { code: string }): Promise<CallToolResult> {
    return { isError: true, content: [{ type: 'text', text: 'The mirror is closed.' }], _meta: { code } };
  }
}

@App({
  id: 'ops',
  name: 'Ops',
  tools: [
    DeployTool,
    RelayDeployTool,
    GetTicketTool,
    SummarizeTicketTool,
    ConfirmDeployTool,
    WriteNoteTool,
    SyncMirrorTool,
  ],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
})
class OpsApp {}

/** The code a client reads off an answer: `_meta.code` of an error result, or `data.code` of a JSON-RPC error. */
async function answeredCodeOf(call: Promise<unknown>): Promise<string | undefined> {
  try {
    const result = (await call) as CallToolResult;
    return (result._meta as { code?: string } | undefined)?.code;
  } catch (error) {
    return (error as { data?: { code?: string } }).data?.code;
  }
}

describe('CodeCall and the signals a call passes through', () => {
  let instance: FrontMcpInstance;
  let client: Client;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'codecall-pass-through', version: '1.0.0' },
      apps: [OpsApp],
      logging: { level: LogLevel.Off },
      elicitation: { enabled: true },
    });
    const scope = instance.getScopes()[0];
    if (!scope) throw new Error('the server config produced no scope');
    const { clientTransport, close } = await createInMemoryServer(scope as Parameters<typeof createInMemoryServer>[0]);
    client = new Client({ name: 'codecall-pass-through-spec', version: '1.0.0' });
    await client.connect(clientTransport);
    closeServer = close;
  });

  afterAll(async () => {
    await client.close();
    await closeServer();
  });

  const execute = (script: string) => client.callTool({ name: 'codecall.execute', arguments: { script } });

  it('answers the credentials signal of a called tool, though the script catches it', async () => {
    notesWritten = 0;
    const code = await answeredCodeOf(
      execute(`
        try { await callTool('github.deploy', {}); } catch (error) { /* ignored */ }
        await callTool('notes.write', {}, { throwOnError: false });
        return 'done';
      `),
    );

    expect(code).toBe('TOOL_CREDENTIALS_REQUIRED');
    // The run stopped at the signal: the call after it never reached its tool
    expect(notesWritten).toBe(0);
  });

  it('answers the signal of a tool two calls deep (a tool that calls it with this.callTool())', async () => {
    const code = await answeredCodeOf(execute(`return await callTool('deploy.relay', {});`));

    expect(code).toBe('TOOL_CREDENTIALS_REQUIRED');
  });

  it("gives the script a tool's failed this.callTool() as its public message", async () => {
    const result = (await execute(
      `return await callTool('tickets.summarize', {}, { throwOnError: false });`,
    )) as CallToolResult;
    const run = result.structuredContent as { status: string; result?: { error?: { message?: string } } };

    expect(run.status).toBe('ok');
    expect(run.result?.error?.message).toBe(`Tool "tickets.get" failed: There's no ticket T-9.`);
  });

  it.each(['MIRROR_CLOSED', 'AUTHORIZATION_REQUIRED'])(
    'gives the script an error result a tool answers with, under the code %s as under any other',
    async (code) => {
      notesWritten = 0;
      const caught = (await execute(`
        let message = '';
        try { await callTool('mirror.sync', { code: '${code}' }); } catch (error) { message = error.message; }
        await callTool('notes.write', {});
        return message;
      `)) as CallToolResult;
      const uncaught = (await execute(`return await callTool('mirror.sync', { code: '${code}' });`)) as CallToolResult;

      expect(caught.structuredContent).toMatchObject({ status: 'ok', result: 'The mirror is closed.' });
      expect(notesWritten).toBe(1);
      expect(uncaught.structuredContent).toMatchObject({
        status: 'tool_error',
        error: { code: 'EXECUTION', toolName: 'mirror.sync', message: 'The mirror is closed.' },
      });
    },
  );

  it('answers input_required under protocol 2026-07-28 for a called tool that elicits', async () => {
    const scope = instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0];
    const handler = createWebFetchHandler(scope);
    const response = await handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': 'codecall.execute',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'codecall.execute',
            arguments: { script: `return await callTool('deploy.confirm', {});` },
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
              [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
    );
    const message = (await response.json()) as { result?: { resultType?: string; inputRequests?: object } };

    expect(message.result?.resultType).toBe('input_required');
    expect(Object.keys(message.result?.inputRequests ?? {})).toHaveLength(1);
  });
});

describe('CodeCall run storage and a signal that stops the run', () => {
  @App({
    id: 'ops-kept',
    name: 'Ops kept',
    tools: [DeployTool, WriteNoteTool],
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage: { type: 'memory' }, ttlSeconds: 60 } })],
  })
  class KeptOpsApp {}

  afterEach(() => jest.restoreAllMocks());

  it('keeps the run paused at the stopped call with its completed calls, then answers the signal unchanged', async () => {
    notesWritten = 0;
    const keep = jest.spyOn(CodeCallRunStore.prototype, 'keep');
    const client = await connect(
      { info: { name: 'codecall-kept-stop', version: '1.0.0' }, apps: [KeptOpsApp], logging: { level: LogLevel.Off } },
      { session: { id: 'kept-stop-session' } },
    );
    try {
      const code = await answeredCodeOf(
        client.callTool('codecall.execute', {
          script: `await callTool('notes.write', {}); await callTool('github.deploy', {}); return 'done';`,
        }),
      );

      expect(code).toBe('TOOL_CREDENTIALS_REQUIRED');
      expect(keep).toHaveBeenCalledTimes(1);
      const [, run] = keep.mock.calls[0];
      expect(run).toMatchObject({
        status: 'paused',
        journal: [{ tool: 'notes.write', outcome: 'success', result: { written: true } }],
        pause: { call: { position: 2, tool: 'github.deploy' }, client: { code: 'TOOL_CREDENTIALS_REQUIRED' } },
      });
      expect(run.journal).toHaveLength(1);
      const runId = await keep.mock.results[0].value;
      expect(runId).toEqual(expect.any(String));

      const resumed = await answeredCodeOf(client.callTool('codecall.resume', { runId }));

      // The resume runs the stopped call again, which still needs the credential; the write is not repeated
      expect(resumed).toBe('TOOL_CREDENTIALS_REQUIRED');
      expect(notesWritten).toBe(1);
    } finally {
      await client.close();
    }
  });
});
