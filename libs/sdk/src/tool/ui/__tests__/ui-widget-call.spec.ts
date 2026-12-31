/**
 * A widget's own `tools/call`, which the bridge marks with `_meta['frontmcp/widgetCall']`, gets the
 * tool's data without the tool's page: the widget that made the call is already on screen. Up to
 * 1.9.2 every such call brought a whole new page (about 36 KB) back into the widget.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META } from '@frontmcp/protocol';
import { WIDGET_CALL_META_KEY } from '@frontmcp/uipack/bridge-runtime';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext, type TemplateContext } from '../../../common';

type TicketInput = { id: string };
type Ticket = { id: string; status: string };

@Tool({
  name: 'get_ticket',
  inputSchema: { id: z.string() },
  ui: { template: (ctx: TemplateContext<TicketInput, Ticket>) => ctx.helpers.html`<h2>${ctx.output.id}</h2>` },
})
class GetTicketTool extends ToolContext {
  async execute(input: TicketInput): Promise<Ticket> {
    return { id: input.id, status: 'open' };
  }
}

@Tool({
  name: 'get_inline_ticket',
  inputSchema: { id: z.string() },
  ui: {
    servingMode: 'inline',
    template: (ctx: TemplateContext<TicketInput, Ticket>) => ctx.helpers.html`<h2>${ctx.output.id}</h2>`,
  },
})
class GetInlineTicketTool extends ToolContext {
  async execute(input: TicketInput): Promise<Ticket> {
    return { id: input.id, status: 'open' };
  }
}

@Tool({ name: 'get_file_ticket', inputSchema: { id: z.string() }, ui: { template: '<h2 id="ticket"></h2>' } })
class GetFileTicketTool extends ToolContext {
  async execute(input: TicketInput): Promise<Ticket> {
    return { id: input.id, status: 'open' };
  }
}

@Tool({
  name: 'export_tickets',
  inputSchema: {},
  execution: { taskSupport: 'required' },
  _meta: { ui: { visibility: ['model'] } },
})
class ExportTicketsTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [GetTicketTool, GetInlineTicketTool, GetFileTicketTool, ExportTicketsTool] })
class DeskApp {}

const OPENAI_CLIENT = { [MCP_20260728_META.clientInfo]: { name: 'openai-mcp', version: '1.0.0' } };

describe('a widget calling a tool that has a widget', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'widget-call', version: '1.0.0' },
      apps: [DeskApp],
      tasks: { enabled: true },
    });
  });

  it('gets the data without the page when the bridge marks the call', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'get_ticket', arguments: { id: 'T-1' } },
      { meta: { [WIDGET_CALL_META_KEY]: true } },
    );

    expect(message.result?.['structuredContent']).toEqual({ id: 'T-1', status: 'open' });
    expect(message.result?.['_meta']).not.toHaveProperty('ui/html');
  });

  it('gets the data without the page of a widget that is one page for every call, marked or not', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'get_file_ticket', arguments: { id: 'T-1' } },
      { meta: OPENAI_CLIENT },
    );

    expect(message.result?.['structuredContent']).toEqual({ id: 'T-1', status: 'open' });
    expect(message.result?.['_meta'] ?? {}).not.toHaveProperty('ui/html');
  });

  it("still renders the page for an OpenAI client when the tool asks for servingMode 'inline'", async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'get_inline_ticket', arguments: { id: 'T-1' } },
      { meta: OPENAI_CLIENT },
    );

    expect(message.result?.['_meta']).toHaveProperty('ui/html');
  });

  it('is told of no such tool when the tool is for the model alone, before the client is asked for tasks', async () => {
    const call = async (name: string, meta: Record<string, unknown>) =>
      (await rpc20260728(server.handler, 'tools/call', { name, arguments: {} }, { meta })).message.error;
    const refused = await call('export_tickets', { [WIDGET_CALL_META_KEY]: true });

    expect(refused?.code).toBe(-32602);
    // In development a second line says why
    expect(refused?.message.split('\n')[0]).toBe('Tool "export_tickets" not found');
    expect((await call('export_tickets', {}))?.code).toBe(-32021);
  });

  it('still renders the page for the model and the host', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'get_ticket',
      arguments: { id: 'T-1' },
    });

    expect(message.result?.['_meta']).toHaveProperty('ui/html');
  });
});

describe('the address of a page', () => {
  it('has to begin with ui://, or the start stops', async () => {
    @Tool({ name: 'card', inputSchema: {}, ui: { template: '<p>Card</p>', resourceUri: 'https://desk.test/card' } })
    class CardTool extends ToolContext {
      async execute() {
        return {};
      }
    }
    @App({ id: 'cards', name: 'Cards', tools: [CardTool] })
    class CardsApp {}

    await expect(
      createTestFetchServer({ info: { name: 'cards', version: '1.0.0' }, apps: [CardsApp] }),
    ).rejects.toThrow('Tool "card": ui.resourceUri "https://desk.test/card" has to begin with "ui://".');
  });
});
