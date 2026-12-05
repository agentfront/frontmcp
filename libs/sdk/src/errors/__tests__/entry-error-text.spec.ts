/**
 * An error reads the same from a tool, a resource and a prompt: a public error's text is its public message in
 * development too, and an internal error's development text is its own message, without the stack of the error it
 * wraps (that stays in `_meta.stack` and the log).
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Prompt, PromptContext, Resource, ResourceContext, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ElicitationDisabledError } from '../elicitation.error';
import { MASKED_ERROR_HINT } from '../mcp.error';

const PUBLIC_TEXT = 'Elicitation is disabled on this server.';

@Tool({ name: 'confirm', inputSchema: { how: z.string() } })
class ConfirmTool extends ToolContext {
  async execute(input: { how: string }): Promise<{ ok: boolean }> {
    if (input.how === 'crash') throw new Error('lookup is down');
    throw new ElicitationDisabledError();
  }
}

@Resource({ name: 'confirmation', uri: 'demo://confirmation' })
class ConfirmationResource extends ResourceContext {
  async execute(): Promise<never> {
    throw new ElicitationDisabledError();
  }
}

@Prompt({ name: 'confirm_prompt', arguments: [] })
class ConfirmPrompt extends PromptContext {
  async execute(): Promise<never> {
    throw new ElicitationDisabledError();
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ConfirmTool], resources: [ConfirmationResource], prompts: [ConfirmPrompt] })
class DeskApp {}

describe('the text of an entry error in development', () => {
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;
  let client: Awaited<ReturnType<typeof direct.connect>>;

  beforeAll(async () => {
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'entry-error-text', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    client = await direct.connect();
  });

  afterAll(async () => {
    await client.close();
    await direct.dispose();
  });

  const callTool = async (how: string) =>
    (await client.callTool('confirm', { how })) as {
      isError?: boolean;
      content: Array<{ type: 'text'; text: string }>;
      _meta?: Record<string, unknown>;
    };

  it('is the public message of a public error, from a tool as from a resource and a prompt', async () => {
    const tool = await callTool('disabled');
    const resource = await client.readResource('demo://confirmation').catch((error: Error) => error);
    const prompt = await client.getPrompt('confirm_prompt').catch((error: Error) => error);

    expect(tool.isError).toBe(true);
    expect(tool.content).toEqual([{ type: 'text', text: PUBLIC_TEXT }]);
    expect((resource as Error).message).toContain(PUBLIC_TEXT);
    expect((prompt as Error).message).toContain(PUBLIC_TEXT);
  });

  it("is an internal error's own message with a hint to use ToolError, without the stack of the error it wraps", async () => {
    const tool = await callTool('crash');
    const [content] = tool.content;

    expect(content.text).toBe(`Tool "confirm" execution failed: lookup is down\n${MASKED_ERROR_HINT}`);
    expect(tool._meta?.['stack']).toEqual(expect.any(String));
  });
});
