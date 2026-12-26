import type { ModelContext, ModelContextTool } from '@frontmcp/plugin-webmcp';

import { createShopServer } from './server';

/** Stands in for `document.modelContext`: keeps what the page registers, and calls it as an agent would. */
class PageModelContext implements ModelContext {
  readonly tools = new Map<string, ModelContextTool>();

  async registerTool(tool: ModelContextTool, options?: { signal?: AbortSignal }) {
    this.tools.set(tool.name, tool);
    options?.signal?.addEventListener('abort', () => this.tools.delete(tool.name));
  }

  call(name: string, input: Record<string, unknown> = {}) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`No tool "${name}" is registered`);
    return tool.execute(input, { signal: new AbortController().signal });
  }
}

describe('the basic example', () => {
  let page: PageModelContext;
  let user: string | undefined;
  let server: Awaited<ReturnType<typeof createShopServer>>;

  beforeEach(async () => {
    page = new PageModelContext();
    user = undefined;
    server = await createShopServer({ currentUser: () => user, modelContext: page });
    // The plugin registers the tools once the server is ready
    while (page.tools.size < 2) await new Promise((resolve) => setImmediate(resolve));
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('offers the tools to the agents of the browser, but the one kept from them', () => {
    expect([...page.tools.keys()].sort()).toEqual(['shop.check_out', 'shop.search_products']);
    expect(page.tools.get('shop.check_out')?.annotations).toEqual({ consequentialHint: true });
  });

  it("runs an agent's call", async () => {
    await expect(page.call('shop.search_products', { query: 'blue' })).resolves.toEqual({ products: ['blue mug'] });
  });

  it('runs each call as the person who is signed in at that moment', async () => {
    await expect(page.call('shop.check_out')).rejects.toThrow();

    user = 'alice';
    await expect(page.call('shop.check_out')).resolves.toEqual({ orderedBy: 'alice' });
  });

  it('takes the tools back when the server is disposed', async () => {
    await server.dispose();

    expect(page.tools.size).toBe(0);
  });
});
