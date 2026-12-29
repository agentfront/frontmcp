import { type ScopeEntry, type ToolEntry } from '@frontmcp/sdk';

import { ToolSearchService } from '../services/tool-search.service';

/** A bundler for Cloudflare Workers takes `vectoriadb/worker`, which has TF-IDF only and no `VectoriaDB` class. */
jest.mock('vectoriadb', () => jest.requireActual('vectoriadb/worker'));

const tools = [
  { name: 'users_list', fullName: 'users_list', metadata: { name: 'users_list', description: 'List all users' } },
  { name: 'fields_water', fullName: 'fields_water', metadata: { name: 'fields_water', description: 'Water a field' } },
] as unknown as ToolEntry[];

const registry = {
  getTools: () => tools,
  subscribe: (_options: unknown, listener: (event: { snapshot: unknown[] }) => void) => {
    listener({ snapshot: tools });
    return () => undefined;
  },
};

function createScope() {
  const warn = jest.fn();
  const logger = { warn, error: jest.fn(), info: jest.fn(), debug: jest.fn(), verbose: jest.fn(), child: () => logger };
  const scope = { logger, tools: registry } as unknown as ScopeEntry;
  return { scope, warn };
}

describe('ToolSearchService in a bundle for Cloudflare Workers', () => {
  it.each([
    ['tfidf', 0],
    ['ml', 1],
  ] as const)('finds, lists, counts and clears tools with the strategy %s', async (strategy, warnings) => {
    const { scope, warn } = createScope();
    const service = new ToolSearchService({ strategy }, scope);

    const [bestMatch] = await service.search('list users');

    expect(bestMatch?.toolName).toBe('users_list');
    expect(service.getAllToolNames()).toEqual(['users_list', 'fields_water']);
    expect(service.getTotalCount()).toBe(2);
    expect(service.hasTool('fields_water')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(warnings);

    service.clear();
    expect(service.getTotalCount()).toBe(0);
    service.dispose();
  });

  it('reads the tools itself when a search comes before the retry', async () => {
    jest.useFakeTimers();
    try {
      const { scope } = createScope();
      Object.assign(scope, { tools: undefined });
      const service = new ToolSearchService({}, scope);
      Object.assign(scope, { tools: registry });

      expect((await service.search('list users'))[0]?.toolName).toBe('users_list');
      expect(jest.getTimerCount()).toBe(0);
      service.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it('subscribes to the tools once when the retry runs after a search', async () => {
    jest.useFakeTimers();
    const keepRetry = jest.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
    const subscribe = jest.spyOn(registry, 'subscribe');
    try {
      const { scope } = createScope();
      Object.assign(scope, { tools: undefined });
      const service = new ToolSearchService({}, scope);
      Object.assign(scope, { tools: registry });

      await service.search('list users');
      jest.runAllTimers();

      expect(subscribe).toHaveBeenCalledTimes(1);
      service.dispose();
    } finally {
      keepRetry.mockRestore();
      subscribe.mockRestore();
      jest.useRealTimers();
    }
  });
});
