/**
 * An answer of a remote is checked with the output schema of its tool, as the newest list of tools has it: a list comes
 * with the connection, and again with each refresh and each health check.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import type { FrontMcpLogger } from '../../common';
import { McpClientService } from '../mcp-client.service';

/** The type the remote's tools give their `total` in, in its next list. */
let totalType: 'string' | 'integer';
/** The tools on the second page of its list, if it has one. */
let secondPage: object[] | undefined;

function fakeRemote(): void {
  const outputSchema = () => ({ type: 'object', properties: { total: { type: totalType } }, required: ['total'] });
  const tools = () => [
    { name: 'cart', inputSchema: { type: 'object' }, outputSchema: outputSchema() },
    {
      name: 'order',
      inputSchema: { type: 'object' },
      outputSchema: { $id: 'http://remote.test/order', ...outputSchema() },
    },
  ];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { arguments?: { total: unknown }; cursor?: string };
    };
    if (id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'shop', version: '1' },
      },
      'tools/list': params?.cursor ? { tools: secondPage } : { tools: tools(), nextCursor: secondPage && 'second' },
      'tools/call': { content: [], structuredContent: { total: params?.arguments?.total } },
    };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] ?? {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

describe('the check of what a remote tool answers', () => {
  let service: McpClientService;
  let logger: FrontMcpLogger;

  beforeEach(async () => {
    totalType = 'integer';
    secondPage = undefined;
    fakeRemote();
    logger = createMockLogger();
    service = new McpClientService(logger, { enableHealthCheck: false, enableRetry: false });
    await service.connect({
      appId: 'shop',
      name: 'shop',
      transportType: 'http',
      url: 'http://remote.test/mcp',
      transportOptions: { fallbackToSSE: false, retryAttempts: 0 },
    });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it('goes on after a second list of its tools', async () => {
    await service.discoverCapabilities('shop');

    for (const tool of ['cart', 'order']) {
      const { structuredContent } = await service.callTool('shop', tool, { total: 3 });
      expect(structuredContent).toEqual({ total: 3 });
      await expect(service.callTool('shop', tool, { total: 'three' })).rejects.toThrow(
        "Structured content does not match the tool's output schema: data/total must be integer",
      );
    }
  });

  it('goes by the output schema of the newest list', async () => {
    totalType = 'string';
    await service.discoverCapabilities('shop');

    for (const tool of ['cart', 'order']) {
      const { structuredContent } = await service.callTool('shop', tool, { total: 'three' });
      expect(structuredContent).toEqual({ total: 'three' });
      await expect(service.callTool('shop', tool, { total: 3 })).rejects.toThrow('data/total must be string');
    }
  });

  it('checks a text with the pattern of its schema', async () => {
    const outputSchema = { type: 'object', properties: { total: { type: 'string', pattern: '^[a-z]+ [a-z]+$' } } };
    secondPage = [{ name: 'quote', inputSchema: { type: 'object' }, outputSchema }];
    await service.discoverCapabilities('shop');

    const { structuredContent } = await service.callTool('shop', 'quote', { total: 'three euros' });
    expect(structuredContent).toEqual({ total: 'three euros' });
    await expect(service.callTool('shop', 'quote', { total: '3 euros' })).rejects.toThrow('must match pattern');
  });

  it('checks the types of an answer beside a pattern that it leaves out for a $dynamicRef', async () => {
    const properties = { total: { type: 'integer' }, unit: { type: 'string', pattern: '[a-z]+@' } };
    const outputSchema = { type: 'object', properties, items: { $dynamicRef: '#a' }, required: ['total'] };
    secondPage = [{ name: 'quote', inputSchema: { type: 'object' }, outputSchema }];
    await service.discoverCapabilities('shop');

    const { structuredContent } = await service.callTool('shop', 'quote', { total: 3 });
    expect(structuredContent).toEqual({ total: 3 });
    await expect(service.callTool('shop', 'quote', { total: 'three' })).rejects.toThrow('data/total must be integer');
    await expect(service.callTool('shop', 'quote', {})).rejects.toThrow("must have required property 'total'");
    const warnings = jest.mocked(logger.warn).mock.calls.map(([line]) => line);
    expect(warnings.filter((line) => line.includes('its output schema'))).toEqual([
      expect.stringMatching(
        /are checked without the limited patterns of its output schema: .* \$dynamicRef at \/items$/,
      ),
    ]);
  });

  it('checks the types of an answer beside a text that reaches the step limit of its pattern', async () => {
    const address = { type: 'object', properties: { code: { type: 'string', pattern: '^[0-9]+$' } } };
    const properties = {
      text: { type: 'string', pattern: '[a-z]+@' },
      size: { type: 'integer' },
      address: { oneOf: [{ $ref: '#/$defs/address' }, { type: 'null' }] },
    };
    const outputSchema = { type: 'object', properties: { total: { type: 'object', properties } }, $defs: { address } };
    secondPage = [{ name: 'quote', inputSchema: { type: 'object' }, outputSchema }];
    await service.discoverCapabilities('shop');
    const text = 'a'.repeat(40_000);
    const quote = (total: unknown) => service.callTool('shop', 'quote', { total });

    const { structuredContent } = await quote({ text, size: 3, address: null });
    expect(structuredContent).toEqual({ total: { text, size: 3, address: null } });
    await expect(quote({ text, size: 'three' })).rejects.toThrow('data/total/size must be integer');
    await expect(quote({ text, address: { code: 'a' } })).rejects.toThrow('must match pattern "^[0-9]+$"');
    await expect(quote({ text: 'a', size: 3 })).rejects.toThrow('must match pattern');
    const warnings = jest.mocked(logger.warn).mock.calls.map(([line]) => line);
    expect(warnings.filter((line) => line.includes('its output schema'))).toEqual([
      'The remote app "shop" has a tool whose answers are checked without the limited patterns of its output schema: ' +
        'those with a text that reaches the step limit of a pattern',
    ]);
  });

  it('leaves out a tool whose output schema refers to one of another page, and that tool only', async () => {
    const inputSchema = { type: 'object' };
    secondPage = [
      { name: 'reorder', inputSchema, outputSchema: { type: 'object', $ref: 'http://remote.test/order' } },
      { name: 'refund', inputSchema, outputSchema: { type: 'object', properties: { total: { type: 'integer' } } } },
    ];
    for (let list = 0; list < 2; list++) {
      const { tools } = await service.discoverCapabilities('shop');
      expect(tools.map(({ name }) => name)).toEqual(['cart', 'order', 'reorder', 'refund']);
    }

    const { structuredContent } = await service.callTool('shop', 'reorder', { total: 'three' });
    expect(structuredContent).toEqual({ total: 'three' });
    await expect(service.callTool('shop', 'refund', { total: 'three' })).rejects.toThrow('data/total must be integer');
    const warnings = jest.mocked(logger.warn).mock.calls.map(([line]) => line);
    expect(warnings.filter((line) => line.includes('not checked'))).toEqual([
      'The remote app "shop" has a tool whose answers are not checked with its output schema: ' +
        "can't resolve reference http://remote.test/order from id #",
    ]);
  });
});
