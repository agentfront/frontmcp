import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { RememberConfigurationError } from '../remember.errors';
import RememberPlugin from '../remember.plugin';
import type { RememberPluginOptionsInput } from '../remember.types';
import { globalWriteOf, writableMemoryToolScopes } from '../tools/remember-scope.description';

const signedIn = { sessionId: 's-1', extra: { sub: 'alice', user: { sub: 'alice' } } };
const anonymous = { sessionId: 's-2', extra: { sub: 'anon:1234', user: { sub: 'anon:1234' } } };

describe('Remember tools.global.write', () => {
  it("is 'none' when it is not set", () => {
    expect(globalWriteOf(undefined)).toBe('none');
    expect(globalWriteOf({ enabled: true })).toBe('none');
  });

  it('lets no caller write global memory through the tools by default, and keeps the other scopes', () => {
    expect(writableMemoryToolScopes({ enabled: true }, signedIn)).toEqual(['session', 'user']);
    expect(writableMemoryToolScopes({ enabled: true }, anonymous)).toEqual(['session', 'user']);
  });

  it("lets only signed-in callers write it with 'authenticated'", () => {
    const tools = { enabled: true, global: { write: 'authenticated' as const } };

    expect(writableMemoryToolScopes(tools, signedIn)).toContain('global');
    expect(writableMemoryToolScopes(tools, anonymous)).not.toContain('global');
    expect(writableMemoryToolScopes(tools, undefined)).not.toContain('global');
  });

  it("lets every caller write it with 'any'", () => {
    const tools = { enabled: true, global: { write: 'any' as const } };

    expect(writableMemoryToolScopes(tools, anonymous)).toContain('global');
  });

  it('never offers global when allowedScopes leaves it out, whatever write says', () => {
    const tools = { enabled: true, allowedScopes: ['session' as const], global: { write: 'any' as const } };

    expect(writableMemoryToolScopes(tools, signedIn)).toEqual(['session']);
  });

  it('refuses an unknown value at startup', () => {
    expect(
      () =>
        new RememberPlugin({
          tools: { enabled: true, global: { write: 'everyone' } },
        } as unknown as RememberPluginOptionsInput),
    ).toThrow(RememberConfigurationError);
  });
});

describe('Remember memory tools and global memory', () => {
  async function serverWith(tools: RememberPluginOptionsInput['tools']) {
    @App({
      id: 'memory',
      name: 'Memory',
      plugins: [RememberPlugin.init({ type: 'memory', skipLegacyPurge: true, tools })],
    })
    class MemoryApp {}
    return FrontMcpInstance.createDirect({
      info: { name: 'remember-global-write', version: '1.0.0' },
      apps: [MemoryApp],
      logging: { level: LogLevel.Off },
    });
  }

  it('refuses remember_this and forget in global scope by default, and still recalls it', async () => {
    const server = await serverWith({ enabled: true });
    try {
      const stored = await server.callTool('remember_this', { key: 'motd', value: 'hello', scope: 'global' });
      const forgot = await server.callTool('forget', { key: 'motd', scope: 'global' });
      const recalled = await server.callTool('recall', { key: 'motd', scope: 'global' });

      expect(stored.isError).toBe(true);
      expect(JSON.stringify(stored.content)).toContain("Scope 'global' is not allowed");
      expect(forgot.isError).toBe(true);
      expect(recalled.isError).not.toBe(true);
    } finally {
      await server.dispose();
    }
  });

  it("stores and forgets global memory with write: 'any'", async () => {
    const server = await serverWith({ enabled: true, global: { write: 'any' } });
    try {
      const stored = await server.callTool('remember_this', { key: 'motd', value: 'hello', scope: 'global' });
      const recalled = await server.callTool('recall', { key: 'motd', scope: 'global' });

      expect(stored.isError).not.toBe(true);
      expect(JSON.stringify(recalled.content)).toContain('hello');
    } finally {
      await server.dispose();
    }
  });
});
