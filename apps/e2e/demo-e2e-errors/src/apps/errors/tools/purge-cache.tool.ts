import { Tool, ToolContext } from '@frontmcp/sdk';

/** An internal tool: tools in process may call it, a client is never listed it and gets the unknown-tool answer. */
@Tool({
  name: 'purge-cache',
  description: 'Purges the cache; internal only',
  inputSchema: {},
  visibility: 'internal',
})
export default class PurgeCacheTool extends ToolContext {
  async execute(): Promise<{ purged: boolean }> {
    return { purged: true };
  }
}
