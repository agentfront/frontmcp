import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'my-session',
  description: 'The session id the server verified for this caller',
  inputSchema: {},
  outputSchema: { sessionId: z.string().nullable() },
})
export default class MySessionTool extends ToolContext {
  async execute() {
    const authInfo = this.getAuthInfo();
    const verified = authInfo.sessionId ?? authInfo.extra?.['sessionId'];
    return { sessionId: typeof verified === 'string' ? verified : null };
  }
}
