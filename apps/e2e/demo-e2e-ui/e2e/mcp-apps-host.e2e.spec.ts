/**
 * E2E: what an MCP Apps host, ChatGPT among them, gets of a tool with a widget under the default settings.
 */
import { expect, test } from '@frontmcp/testing';

const CHATGPT = {
  transport: 'streamable-http' as const,
  clientInfo: { name: 'openai-mcp', version: '1.0.0' },
  capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
};

test.describe('An MCP Apps host', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test('gets a React widget from its ui:// resource, and only the data with a call', async ({ server }) => {
    const client = await server.createClient(CHATGPT);
    const tool = (await client.tools.list()).find(({ name }) => name === 'react-weather');
    const { resourceUri } = tool?._meta?.['ui'] as { resourceUri: string };
    const page = (await client.resources.read(resourceUri)).text() ?? '';
    const result = await client.tools.call('react-weather', { location: 'Lisbon' });

    expect(page).toContain('<script type="module">');
    expect(page).not.toContain('Waiting for tool output');
    expect(result.raw.structuredContent).toMatchObject({ location: 'Lisbon' });
    expect(result).toNotHaveMetaKey('ui/html');
    await client.disconnect();
  });

  test('gets the page of each call when the template needs its data', async ({ server }) => {
    const client = await server.createClient(CHATGPT);
    const shell = (await client.resources.read('ui://widget/html-card.html')).text() ?? '';
    const result = await client.tools.call('html-card', { title: 'Tonight', content: 'Hamlet' });

    expect(shell).toContain("['ui/html']");
    expect(result.raw._meta?.['ui/html']).toContain('Tonight');
    await client.disconnect();
  });

  test('gets the text the tool wrote, and its widget the data', async ({ server }) => {
    const client = await server.createClient(CHATGPT);
    const result = await client.tools.call('own-text-seats', {});

    expect(result.raw.content).toEqual([{ type: 'text', text: 'Two seats are free.' }]);
    expect(result.raw.structuredContent).toEqual({ free: 2 });
    expect(result.raw._meta?.['ui/html']).toContain('<p id="free">2 seats are free</p>');
    await client.disconnect();
  });
});
