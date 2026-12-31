import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { rememberAs } from './as-caller';

@Tool({
  name: 'seed-values',
  description: 'Stores two session values for `sessionId` and one user value for `userId`, as a server before 2.0 did',
  inputSchema: { sessionId: z.string().min(1), userId: z.string().min(1), earlier: z.boolean().optional() },
  outputSchema: { stored: z.number() },
})
export default class SeedValuesTool extends ToolContext {
  async execute({ sessionId, userId, earlier }: { sessionId: string; userId: string; earlier?: boolean }) {
    const session = rememberAs(this, sessionId, undefined, earlier);
    await session.set('draft', 'one');
    await session.set('note', 'two');
    await rememberAs(this, `${sessionId}-user`, userId, earlier).set('theme', 'dark', { scope: 'user' });
    return { stored: 3 };
  }
}
