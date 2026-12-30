import { act, renderHook, waitFor } from '@testing-library/react';
import React from 'react';

import type { DirectClient, DirectMcpServer } from '@frontmcp/sdk';

import { ComponentRegistry } from '../../components/ComponentRegistry';
import { FrontMcpContext } from '../../provider/FrontMcpContext';
import { DynamicRegistry } from '../../registry/DynamicRegistry';
import { serverRegistry } from '../../registry/ServerRegistry';
import type { FrontMcpContextValue, ToolInfo } from '../../types';
import { useAITools } from '../useAITools';

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockFormatToolsForPlatform = jest.fn();
const mockFormatResultForPlatform = jest.fn();

jest.mock('@frontmcp/sdk', () => ({
  formatToolsForPlatform: (...args: unknown[]) => mockFormatToolsForPlatform(...args),
  formatResultForPlatform: (...args: unknown[]) => mockFormatResultForPlatform(...args),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeWrapper(overrides?: {
  name?: string;
  tools?: ToolInfo[];
  status?: string;
  server?: DirectMcpServer;
  client?: DirectClient | null;
}) {
  const name = overrides?.name ?? 'default';
  const srv = overrides?.server ?? ({ callTool: jest.fn() } as never as DirectMcpServer);

  serverRegistry.register(name, srv);
  serverRegistry.update(name, {
    tools: overrides?.tools ?? [],
    status: (overrides?.status ?? 'connected') as 'idle' | 'connected' | 'error',
    ...(overrides?.client !== undefined ? { client: overrides.client } : {}),
  });

  const dynamicRegistry = new DynamicRegistry();
  const ctx: FrontMcpContextValue = {
    name,
    registry: new ComponentRegistry(),
    dynamicRegistry,
    getDynamicRegistry: () => dynamicRegistry,
    connect: jest.fn(),
  };

  return ({ children }: { children: React.ReactNode }) => (
    <FrontMcpContext.Provider value={ctx}>{children}</FrontMcpContext.Provider>
  );
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('useAITools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serverRegistry.clear();
  });

  it('formats tools for platform when connected', async () => {
    const tools: ToolInfo[] = [
      { name: 'tool1', description: 'desc1', inputSchema: { type: 'object' } },
      { name: 'tool2', description: 'desc2', inputSchema: { type: 'object' } },
    ];
    const formatted = [{ type: 'function', function: { name: 'tool1' } }];
    mockFormatToolsForPlatform.mockReturnValue(formatted);

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ tools, status: 'connected' }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.tools).toBe(formatted);
    expect(result.current.error).toBeNull();
    expect(mockFormatToolsForPlatform).toHaveBeenCalledWith(
      [
        { name: 'tool1', description: 'desc1', inputSchema: { type: 'object' } },
        { name: 'tool2', description: 'desc2', inputSchema: { type: 'object' } },
      ],
      'openai',
    );
  });

  it('never renders a catalog with a callTool that runs on another client', async () => {
    const callA = jest.fn().mockResolvedValue({ content: [] });
    const callB = jest.fn().mockResolvedValue({ content: [] });
    mockFormatResultForPlatform.mockReturnValue('ok');
    mockFormatToolsForPlatform.mockImplementation((tools: { name: string }[]) => tools.map((tool) => tool.name));
    const wrapper = makeWrapper({
      name: 'a',
      tools: [{ name: 'tool_a', inputSchema: { type: 'object' } }],
      client: { callTool: callA } as never as DirectClient,
    });
    makeWrapper({
      name: 'b',
      tools: [{ name: 'tool_b', inputSchema: { type: 'object' } }],
      client: { callTool: callB } as never as DirectClient,
    });
    const renders: ReturnType<typeof useAITools<'openai'>>[] = [];

    const { rerender } = renderHook(
      ({ server }) => {
        const hook = useAITools('openai', { server });
        renders.push(hook);
        return hook;
      },
      { wrapper, initialProps: { server: 'a' } },
    );
    await waitFor(() => expect(renders.at(-1)?.tools).toEqual(['tool_a']));
    rerender({ server: 'b' });
    await waitFor(() => expect(renders.at(-1)?.tools).toEqual(['tool_b']));

    for (const render of renders.filter((hook) => hook.tools)) {
      const [listed] = render.tools as unknown as string[];
      await act(async () => {
        await render.callTool(listed as string, {});
      });
      expect((listed === 'tool_a' ? callA : callB).mock.calls.at(-1)).toEqual([listed, {}]);
    }
    expect(callA.mock.calls.every(([name]) => name === 'tool_a')).toBe(true);
    expect(callB.mock.calls.every(([name]) => name === 'tool_b')).toBe(true);
  });

  it('keeps the error of the catalog in use when a call on another one fails later', async () => {
    let failA: (error: Error) => void = () => undefined;
    const callA = jest.fn(
      () =>
        new Promise((_resolve, reject) => {
          failA = reject;
        }),
    );
    const failureB = new Error('b failed');
    const callB = jest.fn().mockRejectedValue(failureB);
    mockFormatToolsForPlatform.mockReturnValue([]);
    const wrapper = makeWrapper({
      name: 'a',
      tools: [{ name: 'tool_a', inputSchema: { type: 'object' } }],
      client: { callTool: callA } as never as DirectClient,
    });
    makeWrapper({
      name: 'b',
      tools: [{ name: 'tool_b', inputSchema: { type: 'object' } }],
      client: { callTool: callB } as never as DirectClient,
    });
    const { result, rerender } = renderHook(({ server }) => useAITools('openai', { server }), {
      wrapper,
      initialProps: { server: 'a' },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    const runningOnA = result.current.callTool('tool_a', {}).catch((error: unknown) => error);
    rerender({ server: 'b' });
    await act(async () => {
      await result.current.callTool('tool_b', {}).catch(() => undefined);
    });
    expect(result.current.error).toBe(failureB);
    await act(async () => {
      failA(new Error('a failed'));
      await runningOnA;
    });

    expect(result.current.error).toBe(failureB);
  });

  it('returns null tools when not connected', async () => {
    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ status: 'idle', tools: [] }),
    });

    // When idle, loading should be true and tools null
    expect(result.current.tools).toBeNull();
    expect(result.current.loading).toBe(true);
  });

  it('returns null tools when no tools have inputSchema', async () => {
    const tools: ToolInfo[] = [{ name: 'tool1', description: 'no schema' }, { name: 'tool2' }];

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ tools, status: 'connected' }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.tools).toBeNull();
    expect(mockFormatToolsForPlatform).not.toHaveBeenCalled();
  });

  it('callTool runs through the connected client that listed the tools, not the server, and formats result', async () => {
    const rawResult = { content: [{ type: 'text', text: 'ok' }] };
    const formattedResult = 'ok';
    const mockCallTool = jest.fn().mockResolvedValue(rawResult);
    const mockServerCallTool = jest.fn();
    mockFormatResultForPlatform.mockReturnValue(formattedResult);
    mockFormatToolsForPlatform.mockReturnValue([]);

    const tools: ToolInfo[] = [{ name: 'my_tool', description: 'test', inputSchema: { type: 'object' } }];

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({
        tools,
        status: 'connected',
        server: { callTool: mockServerCallTool } as never as DirectMcpServer,
        client: { callTool: mockCallTool } as never as DirectClient,
      }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    let callResult: unknown;
    await act(async () => {
      callResult = await result.current.callTool('my_tool', { input: 'hello' });
    });

    expect(mockCallTool).toHaveBeenCalledWith('my_tool', { input: 'hello' });
    expect(mockServerCallTool).not.toHaveBeenCalled();
    expect(mockFormatResultForPlatform).toHaveBeenCalledWith(rawResult, 'openai');
    expect(callResult).toBe(formattedResult);
  });

  it('callTool throws when not connected', async () => {
    const tools: ToolInfo[] = [{ name: 'tool1', inputSchema: { type: 'object' } }];
    mockFormatToolsForPlatform.mockReturnValue([]);

    // Register with a null-ish server
    serverRegistry.register('default', null as never as DirectMcpServer);
    serverRegistry.update('default', { tools, status: 'connected' });

    const dynamicRegistry = new DynamicRegistry();
    const ctx: FrontMcpContextValue = {
      name: 'default',
      registry: new ComponentRegistry(),
      dynamicRegistry,
      getDynamicRegistry: () => dynamicRegistry,
      connect: jest.fn(),
    };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <FrontMcpContext.Provider value={ctx}>{children}</FrontMcpContext.Provider>
    );

    const { result } = renderHook(() => useAITools('openai'), { wrapper });

    await expect(result.current.callTool('tool1', {})).rejects.toThrow('FrontMCP not connected');
  });

  it('handles formatting error', async () => {
    const tools: ToolInfo[] = [{ name: 'tool1', inputSchema: { type: 'object' } }];
    mockFormatToolsForPlatform.mockImplementation(() => {
      throw new Error('format failed');
    });

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ tools, status: 'connected' }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error?.message).toBe('format failed');
    expect(result.current.tools).toBeNull();
  });

  it('handles non-Error thrown during formatting', async () => {
    const tools: ToolInfo[] = [{ name: 'tool1', inputSchema: { type: 'object' } }];
    mockFormatToolsForPlatform.mockImplementation(() => {
      throw 'string error';
    });

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ tools, status: 'connected' }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error?.message).toBe('string error');
  });

  it('multi-server support via options.server', async () => {
    const serverTools: ToolInfo[] = [{ name: 'remote_tool', description: 'remote', inputSchema: { type: 'object' } }];
    const mockServerCallTool = jest.fn().mockResolvedValue({ content: [] });
    const formatted = [{ name: 'remote_tool' }];
    mockFormatToolsForPlatform.mockReturnValue(formatted);
    mockFormatResultForPlatform.mockReturnValue('result');

    // Register the named server in the real registry
    serverRegistry.register('analytics', {} as DirectMcpServer);
    serverRegistry.update('analytics', {
      tools: serverTools,
      status: 'connected',
      client: { callTool: mockServerCallTool } as never as DirectClient,
    });

    // Provider context points to 'default' which is idle
    serverRegistry.register('default', {} as DirectMcpServer);

    const dynamicRegistry = new DynamicRegistry();
    const ctx: FrontMcpContextValue = {
      name: 'default',
      registry: new ComponentRegistry(),
      dynamicRegistry,
      getDynamicRegistry: () => dynamicRegistry,
      connect: jest.fn(),
    };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <FrontMcpContext.Provider value={ctx}>{children}</FrontMcpContext.Provider>
    );

    const { result } = renderHook(() => useAITools('claude', { server: 'analytics' }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.tools).toBe(formatted);

    // callTool should use the named server
    await act(async () => {
      await result.current.callTool('remote_tool', { x: 1 });
    });
    expect(mockServerCallTool).toHaveBeenCalledWith('remote_tool', { x: 1 });
  });

  it('callTool sets error and rethrows on server.callTool failure', async () => {
    const callToolError = new Error('call failed');
    const mockCallTool = jest.fn().mockRejectedValue(callToolError);
    mockFormatToolsForPlatform.mockReturnValue([]);

    const tools: ToolInfo[] = [{ name: 'tool1', inputSchema: { type: 'object' } }];

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({
        tools,
        status: 'connected',
        client: { callTool: mockCallTool } as never as DirectClient,
      }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await expect(
      act(async () => {
        await result.current.callTool('tool1', {});
      }),
    ).rejects.toThrow('call failed');
  });

  it('callTool wraps non-Error thrown values', async () => {
    const mockCallTool = jest.fn().mockRejectedValue('raw string');
    mockFormatToolsForPlatform.mockReturnValue([]);

    const tools: ToolInfo[] = [{ name: 'tool1', inputSchema: { type: 'object' } }];

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({
        tools,
        status: 'connected',
        client: { callTool: mockCallTool } as never as DirectClient,
      }),
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await expect(
      act(async () => {
        await result.current.callTool('tool1', {});
      }),
    ).rejects.toThrow('raw string');
  });

  it('sets loading false and tools null when status is error', async () => {
    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ status: 'error', tools: [] }),
    });

    // status=error should NOT be loading
    expect(result.current.loading).toBe(false);
    expect(result.current.tools).toBeNull();
  });

  it('multi-server returns null tools when server entry not registered', async () => {
    // Only register 'default', not 'nonexistent'
    serverRegistry.register('default', {} as DirectMcpServer);

    const dynamicRegistry = new DynamicRegistry();
    const ctx: FrontMcpContextValue = {
      name: 'default',
      registry: new ComponentRegistry(),
      dynamicRegistry,
      getDynamicRegistry: () => dynamicRegistry,
      connect: jest.fn(),
    };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <FrontMcpContext.Provider value={ctx}>{children}</FrontMcpContext.Provider>
    );

    const { result } = renderHook(() => useAITools('openai', { server: 'nonexistent' }), {
      wrapper,
    });

    // status from undefined entry defaults to 'idle' => loading = true
    expect(result.current.tools).toBeNull();
    expect(result.current.loading).toBe(true);
  });
});
