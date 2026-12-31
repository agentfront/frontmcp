import { Tool, ToolContext } from '@frontmcp/sdk';

interface ReadStore {
  get(...args: unknown[]): Promise<unknown>;
}

const counted = new WeakMap<ReadStore, { reads: number }>();

/** How often the task store was read since the last call of this tool. */
@Tool({ name: 'store-reads', description: 'Counts the reads of the task store', inputSchema: {} })
export default class StoreReadsTool extends ToolContext {
  async execute() {
    const { taskStore: store } = this.scope as unknown as { taskStore: ReadStore };
    let count = counted.get(store);
    if (!count) {
      const current = (count = { reads: 0 });
      const get = store.get.bind(store);
      store.get = (...args) => {
        current.reads++;
        return get(...args);
      };
      counted.set(store, count);
    }
    const { reads } = count;
    count.reads = 0;
    return { reads };
  }
}
