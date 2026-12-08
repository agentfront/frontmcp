import { z } from '@frontmcp/lazy-zod';
import {
  RememberConfigToken,
  RememberRetentionSweep,
  RememberStoreToken,
  type RememberStoreInterface,
} from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'sweep-racing-replace',
  description:
    "Runs the retention sweep as if every session value's retention had passed, and sets `key` to `replacement` " +
    'after the sweep read the value and before it deletes it',
  inputSchema: { key: z.string(), replacement: z.string() },
  outputSchema: { compareAndDelete: z.boolean(), replaced: z.boolean() },
})
export default class SweepRacingReplaceTool extends ToolContext {
  async execute({ key, replacement }: { key: string; replacement: string }) {
    const store = this.get(RememberStoreToken);
    const compareAndDelete = store.deleteIfEquals?.bind(store);
    let replaced = false;
    const racing = Object.create(store) as RememberStoreInterface;
    Object.defineProperty(racing, 'deleteIfEquals', {
      value:
        compareAndDelete &&
        (async (storeKey: string, expected: unknown) => {
          if (!replaced && storeKey.endsWith(`:${key}`)) {
            replaced = true;
            await this.remember.set(key, replacement);
          }
          return compareAndDelete(storeKey, expected);
        }),
    });
    const config = { ...this.get(RememberConfigToken), retention: { session: 1 } };
    await new RememberRetentionSweep(racing, config).sweep(Date.now() + 60_000);
    return { compareAndDelete: compareAndDelete !== undefined, replaced };
  }
}
