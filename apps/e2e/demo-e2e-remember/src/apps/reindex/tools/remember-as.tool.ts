import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { rememberAs } from './as-caller';

@Tool({
  name: 'remember-as',
  description: 'Stores a session value for the session `sessionId`',
  inputSchema: { sessionId: z.string().min(1), key: z.string().min(1), value: z.string() },
  outputSchema: { stored: z.boolean() },
})
export default class RememberAsTool extends ToolContext {
  async execute({ sessionId, key, value }: { sessionId: string; key: string; value: string }) {
    await rememberAs(this, sessionId).set(key, value);
    return { stored: true };
  }
}
