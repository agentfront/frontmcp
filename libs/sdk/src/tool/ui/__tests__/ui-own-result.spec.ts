/**
 * A tool with a widget that returns a whole result (`content` and `structuredContent`) keeps both, as a tool without a
 * widget does, and its widget gets the structured part.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext, type TemplateContext } from '../../../common';

type Seats = { free: number };

const RESULT = { content: [{ type: 'text' as const, text: 'Two seats are free.' }], structuredContent: { free: 2 } };
const template = (ctx: TemplateContext<object, Seats>) => ctx.helpers.html`<p>${ctx.output.free} free</p>`;

@Tool({ name: 'without_widget', inputSchema: {}, outputSchema: { free: z.number() } })
class WithoutWidgetTool extends ToolContext {
  async execute() {
    return RESULT;
  }
}

@Tool({
  name: 'static_widget',
  inputSchema: {},
  outputSchema: { free: z.number() },
  ui: { servingMode: 'static', template },
})
class StaticWidgetTool extends ToolContext {
  async execute() {
    return RESULT;
  }
}

@Tool({
  name: 'inline_widget',
  inputSchema: {},
  outputSchema: { free: z.number() },
  ui: { servingMode: 'inline', template },
})
class InlineWidgetTool extends ToolContext {
  async execute() {
    return RESULT;
  }
}

@Tool({ name: 'no_schema', inputSchema: {}, ui: { servingMode: 'inline', template } })
class NoSchemaTool extends ToolContext {
  async execute() {
    return RESULT;
  }
}

@Tool({
  name: 'dual_payload',
  inputSchema: {},
  ui: { servingMode: 'static', template, htmlResponsePrefix: 'The hall' },
})
class DualPayloadTool extends ToolContext {
  async execute() {
    return RESULT;
  }
}

@App({
  id: 'hall',
  name: 'Hall',
  tools: [WithoutWidgetTool, StaticWidgetTool, InlineWidgetTool, NoSchemaTool, DualPayloadTool],
})
class HallApp {}

describe('a tool with a widget that returns a whole result', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'own-result', version: '1.0.0' }, apps: [HallApp] });
  });

  async function call(name: string, meta: Record<string, unknown> = {}) {
    const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: {} }, { meta });
    return message.result as { content: unknown; structuredContent: unknown; _meta?: Record<string, unknown> };
  }

  it.each(['without_widget', 'static_widget', 'inline_widget', 'no_schema'])('%s sends both parts', async (name) => {
    const { content, structuredContent } = await call(name);

    expect(content).toEqual(RESULT.content);
    expect(structuredContent).toEqual(RESULT.structuredContent);
  });

  it.each(['inline_widget', 'no_schema'])('the widget of %s gets the structured part', async (name) => {
    const { _meta } = await call(name);

    expect(_meta?.['ui/html']).toContain('<p>2 free</p>');
  });

  it('a client without widgets gets the text, then the page', async () => {
    const claude = { [MCP_20260728_META.clientInfo]: { name: 'Claude', version: '1.0.0' } };
    const { content } = await call('dual_payload', claude);

    expect(content).toEqual([
      RESULT.content[0],
      { type: 'text', text: expect.stringMatching(/^The hall:\n[^]*2 free/) },
    ]);
  });
});
