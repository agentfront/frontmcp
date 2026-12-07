import { Tool, ToolContext, z } from '@frontmcp/sdk';

import type { VaultProvider } from './vault-provider';

const NOTION_VERSION = '2022-06-28';

/** Notion: each user connects an internal integration secret shared with the pages it may read. */
export const notionProvider: VaultProvider = {
  name: 'notion',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://api.notion.com'],
  factory: async () => null,
  connect: {
    label: 'Notion integration secret',
    verify: async ({ value }) => {
      const response = await fetch('https://api.notion.com/v1/users/me', {
        headers: { Authorization: `Bearer ${value}`, 'Notion-Version': NOTION_VERSION },
      });
      return response.ok
        ? { ok: true, credential: { type: 'bearer', token: value } }
        : { ok: false, message: 'Notion refused that secret.' };
    },
  },
};

@Tool({
  name: 'notion_search',
  description: 'Search the Notion pages the integration can read',
  inputSchema: { query: z.string() },
  authProviders: ['notion'],
  annotations: { readOnlyHint: true, openWorldHint: true },
})
export class NotionSearchTool extends ToolContext {
  async execute({ query }: { query: string }) {
    const response = await this.fetch('https://api.notion.com/v1/search', {
      method: 'POST',
      credentials: { provider: 'notion' },
      headers: { 'content-type': 'application/json', 'Notion-Version': NOTION_VERSION },
      body: JSON.stringify({ query, page_size: 10 }),
    });
    if (!response.ok) this.fail(`Notion answered ${response.status}`);
    const found = (await response.json()) as { results: Array<{ id: string; url: string }> };
    return { pages: found.results.map(({ id, url }) => ({ id, url })) };
  }
}
