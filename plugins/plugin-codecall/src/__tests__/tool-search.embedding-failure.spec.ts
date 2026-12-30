import { EmbeddingService } from 'vectoriadb';

import { type ScopeEntry, type ToolEntry } from '@frontmcp/sdk';

import { ToolSearchService } from '../services/tool-search.service';

/**
 * With the `ml` strategy the embedding model is downloaded on first use. Offline, with no model in
 * the cache, that download fails. The server must keep running and search must keep answering.
 */

function createTool(name: string, description: string): ToolEntry<any, any> {
  return { name, fullName: name, metadata: { name, description } } as unknown as ToolEntry<any, any>;
}

function createScope(tools: ToolEntry<any, any>[]) {
  const warn = jest.fn();
  let toolChangeListener: ((event: { snapshot: unknown[] }) => void) | undefined;
  const scope = {
    logger: {
      warn,
      error: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
      child: () => scope.logger,
    },
    tools: {
      subscribe: jest.fn((options: { immediate?: boolean }, listener: (event: { snapshot: unknown[] }) => void) => {
        toolChangeListener = listener;
        if (options.immediate) listener({ snapshot: tools });
        return () => undefined;
      }),
    },
  } as unknown as ScopeEntry & { logger: { warn: jest.Mock } };
  const changeTools = (snapshot: ToolEntry<any, any>[]) => toolChangeListener?.({ snapshot });
  return { scope, warn, changeTools };
}

describe('ToolSearchService with the ml strategy when the model cannot be loaded', () => {
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', recordUnhandled);
    EmbeddingService.setTransformersModule({
      pipeline: async () => {
        throw new TypeError('fetch failed');
      },
    });
  });

  afterEach(() => {
    process.off('unhandledRejection', recordUnhandled);
    EmbeddingService.clearTransformersModule();
  });

  async function settle() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('does not leave an unhandled rejection behind', async () => {
    const { scope } = createScope([createTool('users_list', 'List all users')]);
    const service = new ToolSearchService({ strategy: 'ml' }, scope);
    await settle();

    expect(unhandled).toEqual([]);
    service.dispose();
  });

  it('logs one warning and still answers searches', async () => {
    const { scope, warn } = createScope([
      createTool('users_list', 'List all users'),
      createTool('invoices_create', 'Create an invoice'),
    ]);
    const service = new ToolSearchService({ strategy: 'ml' }, scope);
    await settle();

    const results = await service.search('list users');

    expect(results.map((result) => result.toolName)).toContain('users_list');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/embedding model/i);
    service.dispose();
  });

  it('searches with TF-IDF from then on, and warns only once', async () => {
    const { scope, warn, changeTools } = createScope([createTool('users_list', 'List all users')]);
    const service = new ToolSearchService({ strategy: 'ml' }, scope);
    await settle();

    changeTools([createTool('users_list', 'List all users'), createTool('invoices_create', 'Create an invoice')]);
    const results = await service.search('create invoice');

    expect(service.getStrategy()).toBe('tfidf');
    expect(results.map((result) => result.toolName)).toContain('invoices_create');
    expect(warn).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('answers a search made while the model is still loading, once indexing is done', async () => {
    const { scope } = createScope([createTool('users_list', 'List all users')]);
    const service = new ToolSearchService({ strategy: 'ml' }, scope);

    const results = await service.search('list users');

    expect(results.map((result) => result.toolName)).toContain('users_list');
    service.dispose();
  });
});

describe('ToolSearchService when the tools come after it', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('answers the first search without waiting for its next look at the scope', async () => {
    const { scope } = createScope([createTool('users_list', 'List all users')]);
    const { tools } = scope;
    const lateScope = Object.assign(scope, { tools: undefined }) as unknown as ScopeEntry;
    const service = new ToolSearchService({ strategy: 'tfidf' }, lateScope);
    Object.assign(lateScope, { tools });

    const results = await service.search('list users');
    jest.runOnlyPendingTimers();

    expect(results.map((result) => result.toolName)).toEqual(['users_list']);
    expect(tools.subscribe).toHaveBeenCalledTimes(1);
    service.dispose();
  });
});

describe('ToolSearchService when a tool change cannot be fully indexed', () => {
  const unreadable = {
    name: 'broken',
    fullName: 'broken',
    get metadata(): never {
      throw new Error('metadata unavailable');
    },
  } as unknown as ToolEntry<any, any>;

  it('skips a tool it cannot read, with a warning, and keeps the other tools searchable', async () => {
    const { scope, warn, changeTools } = createScope([createTool('users_list', 'List all users')]);
    const service = new ToolSearchService({ strategy: 'tfidf' }, scope);

    changeTools([unreadable, createTool('invoices_create', 'Create an invoice')]);
    const results = await service.search('create invoice');

    expect(results.map((result) => result.toolName)).toEqual(['invoices_create']);
    expect(warn).toHaveBeenCalledWith('CodeCall tool search skipped tool "broken": metadata unavailable');
    service.dispose();
  });

  it('keeps the tools searchable with TF-IDF when the model loads but embedding the tools fails', async () => {
    EmbeddingService.setTransformersModule({
      pipeline: async () => async (text: string) => {
        if (text === 'test') return { data: new Float32Array([1, 0, 0]) };
        throw new Error('embedding failed');
      },
    });
    const { scope, changeTools } = createScope([createTool('users_list', 'List all users')]);
    const service = new ToolSearchService({ strategy: 'ml' }, scope);

    changeTools([createTool('users_list', 'List all users'), createTool('invoices_create', 'Create an invoice')]);
    const results = await service.search('create invoice');

    expect(results.map((result) => result.toolName)).toContain('invoices_create');
    expect(service.getStrategy()).toBe('tfidf');
    service.dispose();
    EmbeddingService.clearTransformersModule();
  });
});
