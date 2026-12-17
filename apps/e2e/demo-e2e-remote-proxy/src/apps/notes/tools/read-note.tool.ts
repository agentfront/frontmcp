/**
 * Read Note Tool — the note kept for the signed-in user, and the identity per-user state is kept under.
 */
import { principalScopeIdentity, Tool, ToolContext } from '@frontmcp/sdk';

import '@frontmcp/plugin-remember';

@Tool({
  name: 'read-note',
  description: 'Read the note kept for the signed-in user',
  inputSchema: {},
})
export class ReadNoteTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    const note = await this.remember.get<string>('note', { scope: 'user' });
    return { note: note ?? null, identity: principalScopeIdentity(this.context.authInfo) ?? null };
  }
}
