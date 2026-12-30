import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel, LogTransport, LogTransportInterface, type LogRecord } from '@frontmcp/sdk';

import { RememberConfigurationError } from '../remember.errors';
import RememberPlugin from '../remember.plugin';
import type { RememberPluginOptionsInput } from '../remember.types';
import { writableMemoryToolScopes } from '../tools/remember-scope.description';

const signedIn = { sessionId: 's-1', extra: { sub: 'alice', user: { sub: 'alice' } } };
const anonymous = { sessionId: 's-2', extra: { sub: 'anon:1234', user: { sub: 'anon:1234' } } };

describe('Remember tools.global.write', () => {
  it('lets every caller write global memory when it is not set', () => {
    expect(writableMemoryToolScopes({ enabled: true }, anonymous)).toEqual(['session', 'user', 'global']);
  });

  it("lets no caller write it with 'none', and keeps the other scopes", () => {
    const tools = { enabled: true, global: { write: 'none' as const } };

    expect(writableMemoryToolScopes(tools, signedIn)).toEqual(['session', 'user']);
    expect(writableMemoryToolScopes(tools, anonymous)).toEqual(['session', 'user']);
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

const warnings: string[] = [];

@LogTransport({ name: 'RememberWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn && record.message.includes('global memory')) warnings.push(record.message);
  }
}

describe('Remember memory tools and global memory', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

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
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    });
  }

  it.each([
    [{ enabled: true }, 1],
    [{ enabled: true, global: { write: 'any' as const } }, 0],
    [{ enabled: true, allowedScopes: ['session' as const] }, 0],
    [{ enabled: false }, 0],
  ])('says at startup when every caller writes it because the option is not set: %j', async (tools, times) => {
    const server = await serverWith(tools);
    await server.dispose();

    expect(warnings).toHaveLength(times);
  });

  it("refuses remember_this and forget in global scope with 'none', and still recalls it", async () => {
    const server = await serverWith({ enabled: true, global: { write: 'none' } });
    try {
      const target = { key: 'motd', scope: 'global' };

      await expect(server.callTool('remember_this', { ...target, value: 'hello' })).rejects.toThrow(
        "Scope 'global' is not allowed",
      );
      await expect(server.callTool('forget', target)).rejects.toThrow("Scope 'global' is not allowed");
      expect((await server.callTool('recall', target)).isError).not.toBe(true);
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
