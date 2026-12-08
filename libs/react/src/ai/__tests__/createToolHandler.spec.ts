import type { DirectMcpServer } from '@frontmcp/sdk';

import { createToolCallHandler } from '../createToolHandler';

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockFormatResultForPlatform = jest.fn();

class MockToolCallError extends Error {
  constructor(
    readonly toolName: string,
    readonly result: unknown,
  ) {
    super(`Tool "${toolName}" failed`);
  }
}

jest.mock('@frontmcp/sdk', () => ({
  formatResultForPlatform: (...args: unknown[]) => mockFormatResultForPlatform(...args),
  get ToolCallError() {
    return MockToolCallError;
  },
}));

// ── Tests ────────────────────────────────────────────────────────────────────

describe('createToolCallHandler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('callTool calls server.callTool and formats result', async () => {
    const rawResult = { content: [{ type: 'text', text: 'hello' }] };
    const formattedResult = 'hello';
    const mockCallTool = jest.fn().mockResolvedValue(rawResult);
    mockFormatResultForPlatform.mockReturnValue(formattedResult);

    const server = { callTool: mockCallTool } as unknown as DirectMcpServer;
    const handler = createToolCallHandler(server, 'openai');

    const result = await handler.callTool('my_tool', { key: 'value' });

    expect(mockCallTool).toHaveBeenCalledWith('my_tool', { key: 'value' });
    expect(mockFormatResultForPlatform).toHaveBeenCalledWith(rawResult, 'openai');
    expect(result).toBe(formattedResult);
  });

  it('passes args correctly to server.callTool', async () => {
    const rawResult = { content: [] };
    const mockCallTool = jest.fn().mockResolvedValue(rawResult);
    mockFormatResultForPlatform.mockReturnValue(null);

    const server = { callTool: mockCallTool } as unknown as DirectMcpServer;
    const handler = createToolCallHandler(server, 'claude');

    await handler.callTool('navigate', { path: '/dashboard', replace: true });

    expect(mockCallTool).toHaveBeenCalledWith('navigate', { path: '/dashboard', replace: true });
    expect(mockFormatResultForPlatform).toHaveBeenCalledWith(rawResult, 'claude');
  });

  it('callTool works without args parameter', async () => {
    const rawResult = { content: [{ type: 'text', text: 'done' }] };
    const mockCallTool = jest.fn().mockResolvedValue(rawResult);
    mockFormatResultForPlatform.mockReturnValue('done');

    const server = { callTool: mockCallTool } as unknown as DirectMcpServer;
    const handler = createToolCallHandler(server, 'vercel-ai');

    const result = await handler.callTool('go_back');

    expect(mockCallTool).toHaveBeenCalledWith('go_back', undefined);
    expect(result).toBe('done');
  });

  it('propagates errors from server.callTool', async () => {
    const mockCallTool = jest.fn().mockRejectedValue(new Error('server error'));

    const server = { callTool: mockCallTool } as unknown as DirectMcpServer;
    const handler = createToolCallHandler(server, 'openai');

    await expect(handler.callTool('broken_tool', {})).rejects.toThrow('server error');
  });

  it('works with different platforms', async () => {
    const rawResult = { content: [{ type: 'text', text: 'test' }] };
    const mockCallTool = jest.fn().mockResolvedValue(rawResult);

    const platforms = ['openai', 'claude', 'langchain', 'vercel-ai', 'raw'] as const;
    for (const platform of platforms) {
      mockFormatResultForPlatform.mockReturnValue(`result-${platform}`);

      const server = { callTool: mockCallTool } as unknown as DirectMcpServer;
      const handler = createToolCallHandler(server, platform);

      const result = await handler.callTool('tool', {});
      expect(result).toBe(`result-${platform}`);
      expect(mockFormatResultForPlatform).toHaveBeenCalledWith(rawResult, platform);
    }
  });

  it('rejects with ToolCallError holding the result when a non-raw call answers isError', async () => {
    const failed = { isError: true, content: [{ type: 'text', text: 'boom' }] };
    const server = { callTool: jest.fn().mockResolvedValue(failed) } as unknown as DirectMcpServer;

    for (const platform of ['openai', 'claude', 'langchain', 'vercel-ai'] as const) {
      const error = await createToolCallHandler(server, platform)
        .callTool('broken', {})
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MockToolCallError);
      expect(error).toMatchObject({ toolName: 'broken', result: failed });
    }
    expect(mockFormatResultForPlatform).not.toHaveBeenCalled();
  });

  it('returns the whole isError result for raw calls', async () => {
    const failed = { isError: true, content: [{ type: 'text', text: 'boom' }] };
    mockFormatResultForPlatform.mockImplementation((result: unknown) => result);
    const server = { callTool: jest.fn().mockResolvedValue(failed) } as unknown as DirectMcpServer;

    await expect(createToolCallHandler(server, 'raw').callTool('broken', {})).resolves.toBe(failed);
  });
});
