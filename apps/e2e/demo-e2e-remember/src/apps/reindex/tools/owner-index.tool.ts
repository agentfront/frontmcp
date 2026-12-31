import { z } from '@frontmcp/lazy-zod';
import { RememberConfigToken, RememberStoreToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'owner-index',
  description: 'How many owner index entries `owner` (`session:<id>` or `user:<id>`) has, those of 1.x values included',
  inputSchema: { owner: z.string().min(1) },
  outputSchema: { entries: z.number() },
})
export default class OwnerIndexTool extends ToolContext {
  async execute({ owner }: { owner: string }) {
    const { keyPrefix = 'remember:', earlierKeyPrefix } = this.get(RememberConfigToken);
    let entries = 0;
    for (const start of new Set([keyPrefix, earlierKeyPrefix ?? keyPrefix])) {
      const prefix = `${start}v2:owner:${encodeURIComponent(owner)}:`;
      const keys = await this.get(RememberStoreToken).keys(`${prefix}*`);
      entries += keys.filter((key) => key.startsWith(prefix)).length;
    }
    return { entries };
  }
}
