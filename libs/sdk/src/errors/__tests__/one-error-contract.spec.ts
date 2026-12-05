/**
 * One error contract (#1704), through a real server and its MCP client: an error answers with the same code whether
 * a tool, resource or prompt throws it or passes it to `this.fail()`; `this.fail('message')` is public; a plain
 * `Error` is masked in production on every path, the list handlers included.
 */
import 'reflect-metadata';

import { ConcurrencyLimitError } from '@frontmcp/guard';
import { z } from '@frontmcp/lazy-zod';

import {
  App,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ToolError } from '../mcp.error';

const SECRET = 'postgres://admin:hunter2@db';

@Tool({ name: 'lookup', inputSchema: { how: z.string() } })
class LookupTool extends ToolContext {
  async execute(input: { how: string }): Promise<{ ok: boolean }> {
    switch (input.how) {
      case 'throw':
        throw new Error(`connect failed: ${SECRET}`);
      case 'fail':
        this.fail(new Error(`connect failed: ${SECRET}`));
        break;
      case 'message':
        this.fail('City "Pariss" not found; did you mean Paris?');
        break;
      case 'tool-error':
        throw new ToolError('Quota for this city is used up', { code: 'CITY_QUOTA', data: { city: 'Paris' } });
      case 'guard-throw':
        throw new ConcurrencyLimitError('lookup', 1);
      case 'guard-fail':
        this.fail(new ConcurrencyLimitError('lookup', 1));
    }
    return { ok: true };
  }
}

@Resource({ name: 'report', uri: 'demo://report' })
class ReportResource extends ResourceContext {
  async execute(): Promise<never> {
    this.fail(new Error(`read failed: ${SECRET}`));
  }
}

@Resource({ name: 'archived', uri: 'demo://archived' })
class ArchivedResource extends ResourceContext {
  async execute(): Promise<never> {
    this.fail('This report is archived; read demo://report instead.');
  }
}

@Prompt({ name: 'brief', arguments: [] })
class BriefPrompt extends PromptContext {
  async execute(): Promise<never> {
    throw new Error(`prompt failed: ${SECRET}`);
  }
}

@Prompt({ name: 'brief_message', arguments: [] })
class BriefMessagePrompt extends PromptContext {
  async execute(): Promise<never> {
    this.fail('No brief for an empty week.');
  }
}

const ListPromptsHook = FlowHooksOf('prompts:list-prompts');

/** A plugin whose list hook fails with an error that carries a secret, as a database driver's does. */
@Plugin({ name: 'leaky-list' })
class LeakyListPlugin {
  @ListPromptsHook.Will('findPrompts')
  failList() {
    throw new Error(`catalog query failed: ${SECRET}`);
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [LookupTool],
  resources: [ReportResource, ArchivedResource],
  prompts: [BriefPrompt, BriefMessagePrompt],
  plugins: [LeakyListPlugin],
})
class DeskApp {}

type ToolAnswer = {
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
  _meta?: Record<string, unknown>;
};
type RpcFailure = Error & { code?: number; data?: Record<string, unknown> };

describe('one error contract, in production', () => {
  const originalNodeEnv = process.env['NODE_ENV'];
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;
  let client: Awaited<ReturnType<typeof direct.connect>>;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'production';
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'one-error-contract', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    client = await direct.connect();
  });

  afterAll(async () => {
    await client.close();
    await direct.dispose();
    if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = originalNodeEnv;
  });

  const callTool = async (how: string) => (await client.callTool('lookup', { how })) as ToolAnswer;
  const failure = (run: () => Promise<unknown>) =>
    run().then(
      () => undefined,
      (error: RpcFailure) => error,
    );

  it('answers a plain Error thrown or passed to this.fail() in a tool the same: TOOL_EXECUTION_ERROR, masked', async () => {
    for (const how of ['throw', 'fail']) {
      const answer = await callTool(how);
      expect(answer.isError).toBe(true);
      expect(answer._meta).toMatchObject({ code: 'TOOL_EXECUTION_ERROR', errorId: expect.any(String) });
      expect(answer.content[0].text).not.toContain('hunter2');
      expect(answer._meta).not.toHaveProperty('stack');
    }
  });

  it("shows the model this.fail('message') and a ToolError as they are", async () => {
    const message = await callTool('message');
    const toolError = await callTool('tool-error');

    expect(message.content[0].text).toBe('City "Pariss" not found; did you mean Paris?');
    expect(message._meta).toMatchObject({ code: 'TOOL_ERROR' });
    expect(toolError.content[0].text).toBe('Quota for this city is used up');
    expect(toolError._meta).toMatchObject({ code: 'CITY_QUOTA', city: 'Paris' });
  });

  it("keeps a guard error's code whether the tool throws it or passes it to this.fail()", async () => {
    for (const how of ['guard-throw', 'guard-fail']) {
      expect((await callTool(how))._meta).toMatchObject({ code: 'CONCURRENCY_LIMIT', maxConcurrent: 1 });
    }
  });

  it('answers a resource and a prompt with -32603, masked, under the entry kind code', async () => {
    const resource = await failure(() => client.readResource('demo://report'));
    const prompt = await failure(() => client.getPrompt('brief'));

    expect(resource?.code).toBe(-32603);
    expect(resource?.data).toMatchObject({ code: 'RESOURCE_READ_ERROR' });
    expect(prompt?.code).toBe(-32603);
    expect(prompt?.data).toMatchObject({ code: 'PROMPT_EXECUTION_FAILED' });
    expect(`${resource?.message} ${prompt?.message}`).not.toContain('hunter2');
  });

  it("shows this.fail('message') from a resource and a prompt as it is", async () => {
    const resource = await failure(() => client.readResource('demo://archived'));
    const prompt = await failure(() => client.getPrompt('brief_message'));

    expect(resource?.message).toContain('This report is archived; read demo://report instead.');
    expect(resource?.data).toMatchObject({ code: 'RESOURCE_ERROR' });
    expect(prompt?.message).toContain('No brief for an empty week.');
    expect(prompt?.data).toMatchObject({ code: 'PROMPT_ERROR' });
  });

  it('masks a list hook failure, as every other path does, with data.code and data.errorId', async () => {
    const listed = await failure(() => client.listPrompts());

    expect(listed?.code).toBe(-32603);
    expect(listed?.message).not.toContain('hunter2');
    expect(listed?.data).toMatchObject({ code: 'SERVER_ERROR', errorId: expect.any(String) });
  });
});
