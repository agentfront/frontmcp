import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {};
const outputSchema = z.object({ uris: z.array(z.string()) });

/** Asks the client that calls for its roots. A client that does not answer keeps the call open until `executeMs`. */
@Tool({
  name: 'read-client-roots',
  description: 'Read the workspace folders (roots) of the client that calls',
  inputSchema,
  outputSchema,
  timeout: { executeMs: 3_000 },
})
export default class ReadClientRootsTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    const { sessionId = '' } = this.authInfo;
    const roots = await this.scope.notifications.listRoots(sessionId, { authInfo: this.authInfo });
    return { uris: roots.map(({ uri }) => uri) };
  }
}
