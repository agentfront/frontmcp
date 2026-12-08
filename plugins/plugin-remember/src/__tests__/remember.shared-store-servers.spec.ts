/**
 * Two servers built from one `RememberPlugin.init({ type: 'storage' })` share its store: stopping one leaves the store
 * open for the other, and the store closes when the last of them stops.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type DirectMcpServer } from '@frontmcp/sdk';

import RememberPlugin from '../remember.plugin';
import { RememberAccessorToken } from '../remember.symbols';

@Tool({ name: 'note', inputSchema: { text: z.string().optional() } })
class NoteTool extends ToolContext {
  async execute(input: { text?: string }) {
    const remember = this.get(RememberAccessorToken);
    if (input.text !== undefined) await remember.set('note', input.text, { scope: 'global' });
    return { note: (await remember.get<string>('note', { scope: 'global' })) ?? null };
  }
}

@App({
  id: 'notes',
  name: 'Notes',
  plugins: [
    RememberPlugin.init({
      type: 'storage',
      storage: { type: 'memory' },
      encryption: { enabled: false },
      skipLegacyPurge: true,
    }),
  ],
  tools: [NoteTool],
})
class NotesApp {}

function serve(name: string): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name, version: '1.0.0' },
    apps: [NotesApp],
    logging: { level: LogLevel.Off },
  });
}

describe("RememberPlugin type: 'storage' shared by two servers", () => {
  it('keeps serving the server still running after the other one stops', async () => {
    const first = await serve('remember-shared-first');
    const second = await serve('remember-shared-second');
    try {
      await first.callTool('note', { text: 'kept' });

      await first.dispose();
      const result = await second.callTool('note', {});

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ note: 'kept' });
    } finally {
      await second.dispose();
    }
  });
});
