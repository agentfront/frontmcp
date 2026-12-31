import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../common';

interface InputRequest {
  method: string;
  params: { message: string; requestedSchema?: Record<string, unknown> };
}

interface ToolCallResult {
  resultType?: string;
  inputRequests?: Record<string, InputRequest>;
  requestState?: string;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

@Tool({ name: 'order_shirt', inputSchema: {} })
class OrderShirtTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Which size?', z.object({ size: z.enum(['S', 'M', 'L']) }));
    const size: unknown = answer.content?.size;
    return { status: answer.status, size, typeofSize: typeof size };
  }
}

@Tool({ name: 'pick_username', inputSchema: {} })
class PickUsernameTool extends ToolContext {
  async execute() {
    const usernameSchema = z
      .object({ username: z.string() })
      .refine(async ({ username }) => username !== 'taken', 'That username is taken');
    const answer = await this.elicit('Which username?', usernameSchema);
    return { status: answer.status, username: answer.content?.username };
  }
}

let runs = 0;

/** Its question is another one on every run. */
@Tool({ name: 'book_delivery', inputSchema: {} })
class BookDeliveryTool extends ToolContext {
  async execute() {
    runs += 1;
    const answer = await this.elicit(`Deliver now (${runs})?`, z.object({ ok: z.boolean() }));
    return { status: answer.status };
  }
}

/** Asks two questions, which take turns in being another one than before. */
@Tool({ name: 'book_courier', inputSchema: {} })
class BookCourierTool extends ToolContext {
  async execute() {
    runs += 1;
    await this.elicit(`Courier ${Math.floor(runs / 2)}?`, z.object({ ok: z.boolean() }));
    await this.elicit(`Slot ${runs}?`, z.object({ ok: z.boolean() }));
    return { booked: true };
  }
}

@Tool({ name: 'enter_code', inputSchema: {} })
class EnterCodeTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Which code?', z.object({ code: z.string().regex(/[a-z]+@/) }));
    return { status: answer.status, length: answer.content?.code.length };
  }
}

@Tool({ name: 'enter_codes', inputSchema: {} })
class EnterCodesTool extends ToolContext {
  async execute() {
    const code = { type: 'string', pattern: '[a-z]+@' };
    const properties = { code, second: { $ref: '#/properties/code' } };
    const answer = await this.elicit('Which codes?', { type: 'object', properties, required: ['code'] });
    return { status: answer.status, codes: Object.keys(answer.content ?? {}) };
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [OrderShirtTool, PickUsernameTool, BookDeliveryTool, BookCourierTool, EnterCodeTool, EnterCodesTool],
})
class ShopApp {}

const ELICITATION_CAPABILITIES = { elicitation: { form: {} } };

describe('elicitation under MCP 2026-07-28', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'elicitation-20260728', version: '1.0.0' },
      apps: [ShopApp],
      elicitation: { enabled: true },
    });
  });

  async function listToolNames(capabilities?: Record<string, unknown>): Promise<string[]> {
    const { message } = await rpc20260728(server.handler, 'tools/list', {}, { capabilities });
    const tools = (message.result?.['tools'] as Array<{ name: string }> | undefined) ?? [];
    return tools.map((tool) => tool.name);
  }

  async function acceptFirstElicitation(toolName: string, content: Record<string, unknown>) {
    const firstRound = await rpc20260728(
      server.handler,
      'tools/call',
      { name: toolName, arguments: {} },
      { capabilities: ELICITATION_CAPABILITIES },
    );
    const inputRequired = firstRound.message.result as ToolCallResult | undefined;
    expect(inputRequired?.resultType).toBe('input_required');
    const [inputKey] = Object.keys(inputRequired?.inputRequests ?? {});

    const secondRound = await rpc20260728(
      server.handler,
      'tools/call',
      {
        name: toolName,
        arguments: {},
        inputResponses: { [inputKey]: { action: 'accept', content } },
        requestState: inputRequired?.requestState,
      },
      { capabilities: ELICITATION_CAPABILITIES },
    );
    const answered = secondRound.message.result as ToolCallResult | undefined;
    return { answered, refusalCode: secondRound.message.error?.code ?? answered?._meta?.['code'] };
  }

  it('rejects an accepted answer whose content does not match the requested schema with INVALID_INPUT', async () => {
    const { answered, refusalCode } = await acceptFirstElicitation('order_shirt', { size: 42 });

    expect(answered?.structuredContent).toBeUndefined();
    expect([-32602, 'INVALID_INPUT']).toContain(refusalCode);
  });

  it('returns the parsed content of an accepted answer that matches the requested schema', async () => {
    const { answered } = await acceptFirstElicitation('order_shirt', { size: 'M' });

    expect(answered?.structuredContent).toEqual({ status: 'accept', size: 'M', typeofSize: 'string' });
  });

  it('validates an accepted answer against a schema with an async refinement', async () => {
    const { answered } = await acceptFirstElicitation('pick_username', { username: 'ada' });

    expect(answered?.structuredContent).toEqual({ status: 'accept', username: 'ada' });
  });

  it('rejects an accepted answer that fails an async refinement with INVALID_INPUT', async () => {
    const { answered, refusalCode } = await acceptFirstElicitation('pick_username', { username: 'taken' });

    expect(answered?.structuredContent).toBeUndefined();
    expect([-32602, 'INVALID_INPUT']).toContain(refusalCode);
  });

  it.each([
    ['one question', 'book_delivery', 6],
    ['two questions in turn', 'book_courier', 7],
  ])('asks again a few times when %s changes, with one warning, then ends the call', async (_case, name, rounds) => {
    runs = 0;
    const [scope] = server.instance.getScopes();
    const warn = jest.spyOn(Object.getPrototypeOf(scope.logger), 'warn');
    let asked = 0;
    let retry: Record<string, unknown> = {};
    let result: ToolCallResult | undefined;
    do {
      const { message } = await rpc20260728(
        server.handler,
        'tools/call',
        { name, arguments: {}, ...retry },
        { capabilities: ELICITATION_CAPABILITIES },
      );
      result = message.result as ToolCallResult | undefined;
      const [key] = Object.keys(result?.inputRequests ?? {});
      if (key) asked += 1;
      retry = {
        inputResponses: { [key]: { action: 'accept', content: { ok: true } } },
        requestState: result?.requestState,
      };
    } while (result?.inputRequests && asked < 20);

    expect(asked).toBe(rounds);
    expect(result?._meta).toMatchObject({ code: 'ELICITATION_QUESTION_CHANGED' });
    expect(warn.mock.calls.filter(([text]) => String(text).includes(`a question of "${name}"`))).toHaveLength(1);
    warn.mockRestore();
  });

  describe('an answer with a text that needs more steps than the limit for its pattern', () => {
    const letters = 'a'.repeat(12_000);

    it.each(['enter_code', 'enter_codes'])('is refused for %s', async (toolName) => {
      const { answered, refusalCode } = await acceptFirstElicitation(toolName, { code: letters });

      expect(answered?.structuredContent).toBeUndefined();
      expect([-32602, 'INVALID_INPUT']).toContain(refusalCode);
      expect(JSON.stringify(answered)).toContain('a text of 12000 characters is not matched with the pattern [a-z]+@');
    });

    it('is not one that matches within the limit', async () => {
      const { answered } = await acceptFirstElicitation('enter_code', { code: `${letters}@` });
      expect(answered?.structuredContent).toEqual({ status: 'accept', length: 12_001 });
    });

    it('is counted as the schema of the question is read, with a $ref to a part of it', async () => {
      const { answered } = await acceptFirstElicitation('enter_codes', { code: 'tea@', second: 'cup@' });
      expect(answered?.structuredContent).toEqual({ status: 'accept', codes: ['code', 'second'] });
    });
  });

  it('does not list sendElicitationResult to a client that declares the elicitation capability', async () => {
    const toolNames = await listToolNames(ELICITATION_CAPABILITIES);

    expect(toolNames).toContain('order_shirt');
    expect(toolNames).not.toContain('sendElicitationResult');
  });

  it('does not list sendElicitationResult to a 2026-07-28 client without the elicitation capability', async () => {
    const toolNames = await listToolNames();

    expect(toolNames).toContain('order_shirt');
    expect(toolNames).not.toContain('sendElicitationResult');
  });
});
