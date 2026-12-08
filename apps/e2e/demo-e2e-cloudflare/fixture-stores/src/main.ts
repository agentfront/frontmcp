import 'reflect-metadata';

import CachePlugin from '@frontmcp/plugin-cache';
import RememberPlugin from '@frontmcp/plugin-remember';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';
import { createStorage } from '@frontmcp/utils';

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

@Tool({
  name: 'limited',
  description: 'Answers twice per window, counted in the Durable Object store',
  inputSchema: {},
  rateLimit: { maxRequests: 2, windowMs: 600_000 },
})
class LimitedTool extends ToolContext {
  async execute() {
    return text('ok');
  }
}

@Tool({ name: 'note_set', description: 'Keep a note in Remember (D1)', inputSchema: { note: z.string() } })
class NoteSetTool extends ToolContext {
  async execute(input: { note: string }) {
    await this.remember.set('note', input.note, { scope: 'global' });
    return text('kept');
  }
}

@Tool({ name: 'note_get', description: 'Read the note from Remember (D1)', inputSchema: {} })
class NoteGetTool extends ToolContext {
  async execute() {
    return text(String((await this.remember.get<string>('note', { scope: 'global' })) ?? 'none'));
  }
}

@Tool({ name: 'stamp', description: 'A value cached in KV', inputSchema: {}, cache: { ttl: 600 } })
class StampTool extends ToolContext {
  async execute() {
    return text(crypto.randomUUID());
  }
}

@Tool({
  name: 'race',
  description: 'Five compare-and-sets and five counts at once on one store; answers how many sets won and the counts',
  inputSchema: { type: z.enum(['cloudflare-d1', 'cloudflare-durable-object']), key: z.string() },
})
class RaceTool extends ToolContext {
  async execute(input: { type: 'cloudflare-d1' | 'cloudflare-durable-object'; key: string }) {
    const storage = await createStorage({ type: input.type, fallback: 'error' });
    await storage.set(`status:${input.key}`, 'working');
    const statuses = ['completed', 'failed', 'cancelled', 'input_required', 'working-again'];
    const won = await Promise.all(
      statuses.map((status) => storage.setIfEquals(`status:${input.key}`, 'working', status)),
    );
    const counts = await Promise.all(statuses.map(() => storage.incr(`count:${input.key}`)));
    return text(JSON.stringify({ won: won.filter(Boolean).length, counts: counts.sort((a, b) => a - b) }));
  }
}

@App({
  id: 'cf-stores-app',
  name: 'cf-stores-app',
  tools: [LimitedTool, NoteSetTool, NoteGetTool, StampTool, RaceTool],
})
class CfStoresApp {}

@FrontMcp({
  info: { name: 'cf-stores-fixture', version: '1.0.0' },
  apps: [CfStoresApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  throttle: { enabled: true, storage: { type: 'cloudflare-durable-object', fallback: 'error' } },
  plugins: [
    RememberPlugin.init({ type: 'storage', storage: { type: 'cloudflare-d1', fallback: 'error' } }),
    CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv', fallback: 'error' }, keyByIdentity: false }),
  ],
})
class CfStoresServer {}

export default CfStoresServer;
