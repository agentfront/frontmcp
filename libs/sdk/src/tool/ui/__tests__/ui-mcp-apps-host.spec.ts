/**
 * What an MCP Apps host, ChatGPT among them, gets of a tool with a widget: how to show it, what its page loads, and
 * what to say while the tool runs.
 */
import 'reflect-metadata';

import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';
import { ToolUIRegistry } from '../ui-shared';

const HOST = { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } };

function toolWith(name: string, ui: Record<string, unknown>) {
  @Tool({ name, inputSchema: {}, ui: { template: `<p>${name}</p>`, ...ui } })
  class WidgetTool extends ToolContext {
    async execute() {
      return { free: 2 };
    }
  }
  return WidgetTool;
}

@App({
  id: 'hall',
  name: 'Hall',
  tools: [
    toolWith('plain', {}),
    toolWith('wide', { displayMode: 'fullscreen' }),
    toolWith('small', { displayMode: 'pip' }),
    toolWith('slow', { invocationStatus: { invoking: 'Looking for seats', invoked: 'Seats found' } }),
    toolWith('per_call', { template: () => '<p>seats</p>' }),
    toolWith('per_call_own_size', { template: () => '<p>seats</p>', autoResize: false }),
  ],
})
class HallApp {}

describe('a widget in an MCP Apps host', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'hall', version: '1.0.0' }, apps: [HallApp] });
  });

  async function read(name: string) {
    const uri = `ui://widget/${name}.html`;
    const { message } = await rpc20260728(server.handler, 'resources/read', { uri }, HOST);
    return (message.result?.['contents'] as Array<{ text: string; _meta?: Record<string, unknown> }>)[0];
  }

  it('says how it prefers to be shown, in the terms of MCP Apps and of ChatGPT', async () => {
    expect((await read('plain'))._meta).toBeUndefined();
    expect((await read('wide'))._meta).toEqual({
      ui: { availableDisplayModes: ['inline', 'fullscreen', 'pip'], preferredDisplayMode: 'fullscreen' },
      'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' },
    });
  });

  it('leaves out a mode that ChatGPT does not have', async () => {
    expect((await read('small'))._meta).toEqual({
      ui: { availableDisplayModes: ['inline', 'fullscreen', 'pip'], preferredDisplayMode: 'pip' },
    });
  });

  it('says what the tool is doing', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/list', {}, HOST);
    const tools = message.result?.['tools'] as Array<{ name: string; _meta: Record<string, unknown> }>;

    expect(tools.find(({ name }) => name === 'slow')?._meta).toMatchObject({
      'openai/toolInvocation/invoking': 'Looking for seats',
      'openai/toolInvocation/invoked': 'Seats found',
    });
  });

  it('has a page that shows what each call brings, when the template needs its data', async () => {
    const { text } = await read('per_call');

    expect(text).toContain("['ui/html']");
    expect(text).not.toContain('<p>seats</p>');
  });

  it('gives that page the sizing options of the tool', async () => {
    expect((await read('per_call_own_size')).text).toContain('window.__mcpWidgetSizing = {"autoResize":false};');
    expect((await read('per_call')).text).not.toContain('window.__mcpWidgetSizing = {');
  });
});

describe('the hosts a React widget loads its scripts from', () => {
  let folder: string;

  beforeAll(async () => {
    folder = await mkdtemp('widget-hosts-');
    await writeFile(`${folder}/seats.widget.jsx`, 'export default function Seats() { return null; }');
  });

  afterAll(() => rm(folder, { recursive: true, force: true }));

  function cspOf(options: Record<string, unknown>) {
    const registry = new ToolUIRegistry();
    registry.updateResourceMetaFromConfig('seats', { template: { file: `${folder}/seats.widget.jsx` }, ...options });
    return registry.getResourceMeta('seats')?.csp;
  }

  it('are none by default, and the CDN with resourceMode: cdn', () => {
    expect(cspOf({})).toBeUndefined();
    expect(cspOf({ resourceMode: 'cdn' })).toEqual({ resourceDomains: ['https://esm.sh'] });
  });

  it('come on top of the ones the tool declares', () => {
    const csp = { connectDomains: ['https://api.example.com'], resourceDomains: ['https://img.example.com'] };

    expect(cspOf({ resourceMode: 'cdn', csp })).toEqual({
      connectDomains: ['https://api.example.com'],
      resourceDomains: ['https://img.example.com', 'https://esm.sh'],
    });
  });
});
