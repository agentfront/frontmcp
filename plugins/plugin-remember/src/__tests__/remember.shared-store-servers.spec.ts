/**
 * Two servers built from one `RememberPlugin.init({ type: 'storage' })` share its store: stopping one leaves the store
 * open for the other, and the store closes when the last of them stops, on a container they share too.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  App,
  createContainer,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  type DirectMcpServer,
  type FrontMcpContainer,
} from '@frontmcp/sdk';

import { RememberStorageProvider } from '../providers/remember-storage.provider';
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

function serve(name: string, container?: FrontMcpContainer): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name, version: '1.0.0' },
    apps: [NotesApp],
    logging: { level: LogLevel.Off },
    ...(container && { container }),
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

  it('closes the store once both servers on one container stopped', async () => {
    const close = jest.spyOn(RememberStorageProvider.prototype, 'close');
    const container = await createContainer({ logging: { level: LogLevel.Off } });
    const first = await serve('remember-container-first', container);
    const second = await serve('remember-container-second', container);
    try {
      await first.callTool('note', { text: 'kept' });

      await first.dispose();
      expect((await second.callTool('note', {})).structuredContent).toEqual({ note: 'kept' });
      expect(close).not.toHaveBeenCalled();
      await second.dispose();

      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await container.dispose();
      close.mockRestore();
    }
  });
});
