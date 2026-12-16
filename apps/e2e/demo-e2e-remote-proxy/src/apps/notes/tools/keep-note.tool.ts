/**
 * Keep Note Tool — keeps a note for the signed-in user (Remember, user scope).
 */
import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import '@frontmcp/plugin-remember';

@Tool({
  name: 'keep-note',
  description: 'Keep a note for the signed-in user',
  inputSchema: { note: z.string() },
})
export class KeepNoteTool extends ToolContext {
  async execute(input: { note: string }) {
    await this.remember.set('note', input.note, { scope: 'user' });
    return { kept: true };
  }
}
