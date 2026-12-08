import { CachePlugin } from '@frontmcp/plugin-cache';
import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

import '@frontmcp/plugin-remember';

// Tools that touch per-caller state, so the suite can check one caller never sees another's.

@Tool({
  name: 'security_write_note',
  description: "Stores a note in the caller's user memory",
  inputSchema: { note: z.string() },
})
class WriteNoteTool extends ToolContext {
  async execute({ note }: { note: string }) {
    await this.remember.set('note', note, { scope: 'user' });
    return { stored: true };
  }
}

@Tool({ name: 'security_read_note', description: "Reads the note in the caller's user memory", inputSchema: {} })
class ReadNoteTool extends ToolContext {
  async execute() {
    return { note: (await this.remember.get<string>('note', { scope: 'user' })) ?? null };
  }
}

@Tool({
  name: 'security_cached_profile',
  description: 'A cached answer that depends on the caller: the cache must key it by who asks',
  inputSchema: {},
  cache: { ttl: 300 },
})
class CachedProfileTool extends ToolContext {
  async execute() {
    const authInfo = this.getAuthInfo();
    const subject = authInfo.extra?.['sub'] ?? authInfo.clientId ?? null;
    return { subject, nonce: crypto.randomUUID() };
  }
}

@Tool({
  name: 'security_internal_admin',
  description: 'Reachable only in process: a client calling it by name must get the unknown-tool answer',
  inputSchema: {},
  visibility: 'internal',
})
class InternalAdminTool extends ToolContext {
  async execute() {
    return { admin: true };
  }
}

@App({
  name: 'security-probe',
  plugins: [RememberPlugin.init({ type: 'memory' }), CachePlugin.init({ type: 'memory' })],
  tools: [WriteNoteTool, ReadNoteTool, CachedProfileTool, InternalAdminTool],
})
export class SecurityProbeApp {}
