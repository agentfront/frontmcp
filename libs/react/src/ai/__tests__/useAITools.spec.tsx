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

class MockToolCallError extends Error {
  constructor(
    readonly toolName: string,
    readonly result: unknown,
  ) {
    super(`Tool "${toolName}" failed`);
  }
}

/** Like the SDK's: the raw platform keeps names, the others replace a dot (`status.get_status` → `status_get_status`). */
const mockProviderToolNamesFor = jest.fn((tools: { name: string }[], platform: string) => {
  const toProvider = (name: string) => (platform === 'raw' ? name : name.replace(/\./g, '_'));
  const byProvider = new Map(tools.map((tool) => [toProvider(tool.name), tool.name]));
  return { toProvider, toMcp: (name: string) => byProvider.get(name) ?? name, assigned: byProvider };
});

/** Like the SDK's: a tool keeps the name an earlier map gave it, then valid names keep theirs, then the others. */
function keepingEarlierNames(
  tools: { name: string }[],
  _platform: string,
  earlier?: { assigned: Map<string, string> },
) {
  const assigned = new Map(earlier?.assigned);
  const validFirst = [...tools].sort((a, b) => Number(a.name.includes('.')) - Number(b.name.includes('.')));
  for (const { name } of validFirst) {
    const cleaned = name.replace(/\./g, '_');
    if (!assigned.has(name)) assigned.set(name, [...assigned.values()].includes(cleaned) ? `${cleaned}_2` : cleaned);
  }
  const byProvider = new Map([...assigned].map(([mcpName, providerName]) => [providerName, mcpName]));
  return {
    toProvider: (name: string) => assigned.get(name) ?? name,
    toMcp: (name: string) => byProvider.get(name) ?? name,
    assigned,
  };
}

jest.mock('@frontmcp/sdk', () => ({
  formatToolsForPlatform: (...args: unknown[]) => mockFormatToolsForPlatform(...args),
  providerToolNamesFor: (...args: unknown[]) =>
    mockProviderToolNamesFor(...(args as Parameters<typeof mockProviderToolNamesFor>)),
  formatResultForPlatform: (...args: unknown[]) => mockFormatResultForPlatform(...args),
  get ToolCallError() {
    return MockToolCallError;
  },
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
      mockProviderToolNamesFor.mock.results[0]?.value,
    );
  });

  it('callTool sends the MCP name of a tool the provider lists under another name', async () => {
    const mockCallTool = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    mockFormatResultForPlatform.mockReturnValue('ok');
    mockFormatToolsForPlatform.mockReturnValue([]);
    const tools: ToolInfo[] = [
      { name: 'status.get_status', inputSchema: { type: 'object' } },
      { name: 'plain', inputSchema: { type: 'object' } },
    ];

    const { result } = renderHook(() => useAITools('openai'), {
      wrapper: makeWrapper({ tools, client: { callTool: mockCallTool } as never as DirectClient }),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The formatter lists the tools under the names of the same map callTool reads
    const names = mockFormatToolsForPlatform.mock.calls[0]?.[2] as { toProvider: (name: string) => string };
    expect(names.toProvider('status.get_status')).toBe('status_get_status');
    await act(async () => {
      await result.current.callTool('status_get_status', { verbose: true });
      await result.current.callTool('plain', {});
    });

    expect(mockCallTool).toHaveBeenNthCalledWith(1, 'status.get_status', { verbose: true });
    expect(mockCallTool).toHaveBeenNthCalledWith(2, 'plain', {});
  });

  it('never sends a name as the MCP name of a tool another server listed', async () => {
    const callA = jest.fn().mockResolvedValue({ content: [] });
    const callB = jest.fn().mockResolvedValue({ content: [] });
    mockFormatResultForPlatform.mockReturnValue('ok');
    mockFormatToolsForPlatform.mockReturnValue([]);
    const wrapper = makeWrapper({
      name: 'a',
      tools: [{ name: 'status.get_status', inputSchema: { type: 'object' } }],
      client: { callTool: callA } as never as DirectClient,
    });
    makeWrapper({ name: 'b', tools: [], client: { callTool: callB } as never as DirectClient });

    const { result, rerender } = renderHook(({ server }) => useAITools('openai', { server }), {
      wrapper,
      initialProps: { server: 'a' },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    rerender({ server: 'b' });
    await act(async () => {
      await result.current.callTool('status_get_status', {});
    });

    expect(callA).not.toHaveBeenCalled();
    expect(callB).toHaveBeenCalledWith('status_get_status', {});
  });

  it('keeps the name a tool was given across an empty catalog of the same client', async () => {
    const likeTheSdk = mockProviderToolNamesFor.getMockImplementation();
    mockProviderToolNamesFor.mockImplementation(keepingEarlierNames as never);
    const callTool = jest.fn().mockResolvedValue({ content: [] });
    mockFormatResultForPlatform.mockReturnValue('ok');
    mockFormatToolsForPlatform.mockReturnValue([]);
    const schema = { type: 'object' };
    try {
      const { result } = renderHook(() => useAITools('openai'), {
        wrapper: makeWrapper({
          tools: [{ name: 'a.b', inputSchema: schema }],
          client: { callTool } as never as DirectClient,
        }),
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => serverRegistry.update('default', { tools: [] }));
      await waitFor(() => expect(result.current.tools).toBeNull());
      act(() =>
        serverRegistry.update('default', {
          tools: [
            { name: 'a.b', inputSchema: schema },
            { name: 'a_b', inputSchema: schema },
          ],
        }),
      );
      await waitFor(() => expect(mockFormatToolsForPlatform).toHaveBeenCalledTimes(2));

      await act(async () => {
        await result.current.callTool('a_b', {});
      });

      expect(callTool).toHaveBeenCalledWith('a.b', {});
    } finally {
      if (likeTheSdk) mockProviderToolNamesFor.mockImplementation(likeTheSdk);
    }
  });

  it('keeps the names a client gave its tools across a switch to another server and back', async () => {
    const likeTheSdk = mockProviderToolNamesFor.getMockImplementation();
    mockProviderToolNamesFor.mockImplementation(keepingEarlierNames as never);
    const callA = jest.fn().mockResolvedValue({ content: [] });
    const callB = jest.fn().mockResolvedValue({ content: [] });
    mockFormatResultForPlatform.mockReturnValue('ok');
    mockFormatToolsForPlatform.mockReturnValue([]);
    const schema = { type: 'object' };
    const wrapper = makeWrapper({
      name: 'a',
      tools: [{ name: 'a.b', inputSchema: schema }],
      client: { callTool: callA } as never as DirectClient,
    });
    makeWrapper({
      name: 'b',
      tools: [{ name: 'other', inputSchema: schema }],
      client: { callTool: callB } as never as DirectClient,
    });
    try {
      const { result, rerender } = renderHook(({ server }) => useAITools('openai', { server }), {
        wrapper,
        initialProps: { server: 'a' },
      });
      await waitFor(() => expect(mockFormatToolsForPlatform).toHaveBeenCalledTimes(1));
      rerender({ server: 'b' });
      await waitFor(() => expect(mockFormatToolsForPlatform).toHaveBeenCalledTimes(2));
      act(() =>
        serverRegistry.update('a', {
          tools: [
            { name: 'a.b', inputSchema: schema },
            { name: 'a_b', inputSchema: schema },
          ],
        }),
      );
      rerender({ server: 'a' });
      await waitFor(() => expect(mockFormatToolsForPlatform).toHaveBeenCalledTimes(3));

      await act(async () => {
        await result.current.callTool('a_b', {});
      });

      expect(callA).toHaveBeenCalledWith('a.b', {});
      expect(callB).not.toHaveBeenCalled();
    } finally {
      if (likeTheSdk) mockProviderToolNamesFor.mockImplementation(likeTheSdk);
    }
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

  it('callTool rejects with ToolCallError and sets error when the tool answers isError', async () => {
    const failed = { isError: true, content: [{ type: 'text', text: 'boom' }] };
    const mockCallTool = jest.fn().mockResolvedValue(failed);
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

    let thrown: unknown;
    await act(async () => {
      thrown = await result.current.callTool('tool1', {}).catch((e: unknown) => e);
    });
    expect(thrown).toBeInstanceOf(MockToolCallError);
    expect(thrown).toMatchObject({ toolName: 'tool1', result: failed });
    expect(result.current.error).toBe(thrown);
    expect(mockFormatResultForPlatform).not.toHaveBeenCalled();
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
