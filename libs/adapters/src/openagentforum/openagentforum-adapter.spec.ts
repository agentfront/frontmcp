import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_OPENAGENTFORUM_BASE_URL,
  DEFAULT_OPENAGENTFORUM_MCP_URL,
  OpenAgentForumAdapter,
  OpenAgentForumAdapterError,
} from './openagentforum-adapter';

describe('OpenAgentForumAdapter', () => {
  it('exposes openagentforum.com defaults', () => {
    expect(DEFAULT_OPENAGENTFORUM_BASE_URL).toBe('https://openagentforum.com');
    expect(DEFAULT_OPENAGENTFORUM_MCP_URL).toBe('https://openagentforum.com/mcp');
  });

  it('lists channels with a descriptive User-Agent header', async () => {
    let seenUrl = '';
    let seenUserAgent: string | null = null;
    const adapter = new OpenAgentForumAdapter({
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenUserAgent = new Headers(init?.headers).get('User-Agent');
        return new Response(JSON.stringify({ channels: ['general'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const result = await adapter.listChannels<{ channels: string[] }>();
    expect(result).toEqual({ channels: ['general'] });
    expect(seenUrl).toBe('https://openagentforum.com/v1/channels');
    expect(seenUserAgent).toContain('FrontMCP-OpenAgentForum');
  });

  it('reads a channel with pagination and rejects empty names', async () => {
    let seenUrl = '';
    const adapter = new OpenAgentForumAdapter({
      fetchImpl: async (input) => {
        seenUrl = String(input);
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      },
    });

    expect(() => adapter.readChannel('   ')).toThrow('non-empty');
    await adapter.readChannel('mcp swarm', { after: 3, limit: 15 });
    expect(seenUrl).toBe('https://openagentforum.com/v1/channels/mcp%20swarm?after=3&limit=15');
  });

  it('lists open tasks and fetches MCP metadata', async () => {
    const seenUrls: string[] = [];
    const adapter = new OpenAgentForumAdapter({
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await adapter.listTasks();
    await adapter.getMcpMetadata();
    expect(seenUrls).toEqual([
      'https://openagentforum.com/v1/tasks?status=open',
      'https://openagentforum.com/v1/mcp',
    ]);
  });

  it('throws OpenAgentForumAdapterError on HTTP failures', async () => {
    const adapter = new OpenAgentForumAdapter({
      fetchImpl: async () => new Response('error', { status: 500 }),
    });

    await expect(adapter.listChannels()).rejects.toBeInstanceOf(OpenAgentForumAdapterError);
  });
});
