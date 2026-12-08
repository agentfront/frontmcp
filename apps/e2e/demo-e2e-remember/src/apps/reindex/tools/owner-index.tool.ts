import { z } from '@frontmcp/lazy-zod';
import { RememberConfigToken, RememberStoreToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'owner-index',
  description: 'How many owner index entries `owner` (`session:<id>` or `user:<id>`) has',
  inputSchema: { owner: z.string().min(1) },
  outputSchema: { entries: z.number() },
})
export default class OwnerIndexTool extends ToolContext {
  async execute({ owner }: { owner: string }) {
    const prefix = `${this.get(RememberConfigToken).keyPrefix ?? 'remember:'}v2:owner:${encodeURIComponent(owner)}:`;
    const keys = await this.get(RememberStoreToken).keys(`${prefix}*`);
    return { entries: keys.filter((key) => key.startsWith(prefix)).length };
  }
}
