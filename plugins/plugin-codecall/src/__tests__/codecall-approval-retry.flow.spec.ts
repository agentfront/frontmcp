/**
 * Approvals through elicitation on protocol 2026-07-28, where the person's answer comes with the client's retry of the
 * request, which runs the script again.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import { App, createWebFetchHandler, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput } from '../codecall.types';

jest.setTimeout(60_000);

const TOKEN = 'sk-approval-retry-0001';

let closed: string[] = [];
let noted: string[] = [];
/** What a count of the users waits for, when it takes long. */
let countHeld: Promise<void> | undefined;

@Tool({
  name: 'users.count',
  description: 'Counts the users, with as many characters of notes on them',
  inputSchema: { notes: z.number().optional() },
  annotations: { readOnlyHint: true },
})
class CountUsersTool extends ToolContext {
  async execute({ notes = 0 }: { notes?: number }) {
    await countHeld;
    return { users: 3, ...(notes > 0 && { notes: 'n'.repeat(notes) }) };
  }
}

@Tool({ name: 'users.note', description: 'Adds a note to a user', inputSchema: { id: z.string() } })
class NoteUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    noted.push(id);
    return { noted: id };
  }
}

@Tool({
  name: 'users.close',
  description: 'Closes a user account for good',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class CloseUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    closed.push(id);
    return { closed: id };
  }
}

@Tool({
  name: 'approvals.grant',
  description: 'Grants an approval for this user, as a person does through the server',
  inputSchema: { id: z.string() },
  codecall: { visibleInListTools: true, enabledInCodeCall: false },
})
class GrantApprovalTool extends ToolContext {
  async execute({ id }: { id: string }) {
    await this.approval.grantUserApproval(id);
    return { granted: id };
  }
}

interface Answer {
  inputRequests?: Record<string, unknown>;
  requestState?: string;
  structuredContent?: {
    status: string;
    reason?: string;
    result?: unknown;
    runId?: string;
    approval?: { id: string };
  };
}

/** A server of its own, as what sends it a script or calls a tool; with `retry`, as the client's retry of a request. */
async function serve(options: CodeCallPluginOptionsInput, approvalPlugin = false) {
  @App({
    id: 'crm',
    name: 'CRM',
    tools: [CountUsersTool, NoteUserTool, CloseUserTool, ...(approvalPlugin ? [GrantApprovalTool] : [])],
    plugins: [
      CodeCallPlugin.init({ mode: 'codecall_only', ...options }),
      ...(approvalPlugin ? [ApprovalPlugin.init({ storage: { type: 'memory' } })] : []),
    ],
  })
  class CrmApp {}
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'codecall-approval-retry', version: '1.0.0' },
    apps: [CrmApp],
    logging: { level: LogLevel.Off },
    elicitation: { enabled: true },
    auth: { mode: 'static', tokens: [TOKEN] },
  });
  const handler = createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
  const callTool = async (name: string, args: Record<string, unknown>, retry: object = {}): Promise<Answer> => {
    const response = await handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${TOKEN}`,
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': name,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            ...retry,
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
              [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
    );
    const body = (await response.json()) as { result?: Answer; error?: unknown };
    if (!body.result) throw new Error(JSON.stringify(body.error));
    return body.result;
  };
  const send = (script: string, retry?: object) => callTool('codecall:execute', { script }, retry);
  return { send, callTool };
}

const accepting = ({ inputRequests = {}, requestState }: Answer) => ({
  inputResponses: Object.fromEntries(
    Object.keys(inputRequests).map((key) => [key, { action: 'accept', content: { approve: true } }]),
  ),
  requestState,
});

describe('CodeCall: an approval whose answer comes with a retry (2026-07-28)', () => {
  beforeEach(() => {
    closed = [];
    noted = [];
    countHeld = undefined;
  });

  it('runs the script again with the answer when a read beside the approval outlasted the review timeout', async () => {
    let endCount: () => void = () => undefined;
    countHeld = new Promise((resolve) => (endCount = resolve));
    const { send } = await serve({ runs: { storage: { type: 'memory' } }, review: { timeoutMs: 3000 } });
    const script =
      "return await parallel(['count', 'u1'], async (id) =>\n" +
      "  id === 'count' ? await callTool('users.count', {}) : await callTool('users.close', { id }),\n" +
      ');';

    const asked = await send(script);
    endCount();
    countHeld = undefined;
    expect(Object.keys(asked.inputRequests ?? {})).toHaveLength(1);
    expect(closed).toEqual([]);

    const done = await send(script, accepting(asked));

    expect(done.structuredContent).toMatchObject({ status: 'ok', result: [{ users: 3 }, { closed: 'u1' }] });
    expect(closed).toEqual(['u1']);
  });

  it('asks nobody after a read when no run is kept paused, and says so', async () => {
    const { send } = await serve({ runs: { resume: false, storage: { type: 'memory' } }, review: {} });
    const script =
      "const { users } = await callTool('users.count', {});\n" +
      "return await callTool('users.close', { id: 'u' + users });";

    const answer = await send(script);

    expect(answer.inputRequests).toBeUndefined();
    expect(answer.structuredContent).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('the run could not be kept paused for the answer, so nobody was asked'),
    });
    expect(closed).toEqual([]);
  });

  it('asks nobody when what the script read does not fit its run record, and says so', async () => {
    const { send } = await serve({ runs: { storage: { type: 'memory' }, maxRecordBytes: 2048 }, review: {} });
    const script =
      "const { users } = await callTool('users.count', { notes: 3000 });\n" +
      "return await callTool('users.close', { id: 'u' + users });";

    const answer = await send(script);

    expect(answer.inputRequests).toBeUndefined();
    expect(answer.structuredContent).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('the run could not be kept paused for the answer, so nobody was asked'),
    });
    expect(closed).toEqual([]);
  });

  it('runs an approved call on the instance the retry reaches, each with a memory store of its own', async () => {
    const options = { runs: { storage: { type: 'memory' as const } }, review: {} };
    const [first, second] = [await serve(options), await serve(options)];
    const script = "const id = 'u' + 1;\nreturn await callTool('users.close', { id });";

    const done = await second.send(script, accepting(await first.send(script)));

    expect(done.structuredContent).toMatchObject({ status: 'ok', result: { closed: 'u1' } });
    expect(closed).toEqual(['u1']);
  });

  it('runs an approved call with its runs and its approvals on Cloudflare KV', async () => {
    const kept = new Map<string, string>();
    const namespace = {
      get: async (key: string) => kept.get(key) ?? null,
      put: async (key: string, value: string) => void kept.set(key, value),
      delete: async (key: string) => void kept.delete(key),
      list: async () => ({ keys: [...kept.keys()].map((name) => ({ name })), list_complete: true }),
    };
    const storage = { type: 'cloudflare-kv' as const, cloudflareKv: { namespace } };
    const { send } = await serve({ runs: { storage }, review: { storage } });
    const script =
      "const { users } = await callTool('users.count', {});\n" +
      "return await callTool('users.close', { id: 'u' + users });";

    const asked = await send(script);
    expect(closed).toEqual([]);
    const done = await send(script, accepting(asked));

    expect(done.structuredContent).toMatchObject({ status: 'ok', result: { closed: 'u3' } });
    expect(closed).toEqual(['u3']);
  });

  describe('after a tool with effects ran', () => {
    const script =
      "const { noted } = await callTool('users.note', { id: 'u1' });\n" +
      "return await callTool('users.close', { id: noted });";

    it('answers needs_changes, and asks for the call in a script of its own', async () => {
      const { send } = await serve({ runs: { storage: { type: 'memory' } }, review: {} });

      const answer = await send(script);

      expect(answer.structuredContent).toMatchObject({
        status: 'needs_changes',
        findings: [{ rule: 'approval-after-effects', message: expect.stringContaining('users.note already ran') }],
      });
      expect(closed).toEqual([]);
    });

    it('pauses the run for the Approval plugin, and a resume goes on from the paused call', async () => {
      const { send, callTool } = await serve({ runs: { storage: { type: 'memory' } }, review: {} }, true);

      const { structuredContent: paused } = await send(script);
      expect(paused).toMatchObject({
        status: 'needs_approval',
        paused: { call: { position: 2, tool: 'users.close' } },
      });
      await callTool('approvals.grant', { id: paused?.approval?.id });
      const { structuredContent: done } = await callTool('codecall:resume', { runId: paused?.runId });

      expect(done).toMatchObject({ status: 'ok', result: { closed: 'u1' } });
      expect([noted, closed]).toEqual([['u1'], ['u1']]);
    });
  });
});
