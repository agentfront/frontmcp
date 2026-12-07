import 'reflect-metadata';

import { CachePlugin } from '@frontmcp/plugin-cache';
import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App, FrontMcp, LogLevel, Tool, ToolContext, z } from '@frontmcp/sdk';

import '@frontmcp/plugin-remember';

import { CalcApp } from '../../src/calc.app';

// A broken server for the mutation check: memory in the global scope and a cache keyed without the caller.

@Tool({ name: 'security_write_note', inputSchema: { note: z.string() } })
class SharedWriteNoteTool extends ToolContext {
  async execute({ note }: { note: string }) {
    await this.remember.set('note', note, { scope: 'global' });
    return { stored: true };
  }
}

@Tool({ name: 'security_read_note', inputSchema: {} })
class SharedReadNoteTool extends ToolContext {
  async execute() {
    return { note: (await this.remember.get<string>('note', { scope: 'global' })) ?? null };
  }
}

@Tool({ name: 'security_cached_profile', inputSchema: {}, cache: { ttl: 300 } })
class SharedCachedProfileTool extends ToolContext {
  async execute() {
    const authInfo = this.getAuthInfo();
    return { subject: authInfo.extra?.['sub'] ?? authInfo.clientId ?? null, nonce: crypto.randomUUID() };
  }
}

@App({
  name: 'security-probe',
  plugins: [RememberPlugin.init({ type: 'memory' }), CachePlugin.init({ type: 'memory', keyByIdentity: false })],
  tools: [SharedWriteNoteTool, SharedReadNoteTool, SharedCachedProfileTool],
})
class SharedProbeApp {}

@FrontMcp({
  info: { name: 'security-suite-mutant', version: '0.0.0' },
  apps: [CalcApp, SharedProbeApp],
  http: { port: parseInt(process.env['PORT'] ?? '3102', 10) },
  logging: { level: LogLevel.Warn },
  auth: {
    mode: 'transparent',
    provider: process.env['IDP_PROVIDER_URL'] ?? 'http://localhost',
    providerConfig: { name: 'security-suite-idp', dcrEnabled: false },
    expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'],
    requiredScopes: [],
    allowAnonymous: false,
  },
})
export default class SharedStateServer {}
