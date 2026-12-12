/**
 * useAITools — generic hook that bridges FrontMCP tools to any AI SDK platform.
 *
 * Reads raw MCP tools from the ServerRegistry, formats them via
 * `formatToolsForPlatform()`, and provides a `callTool` handler that
 * executes through the connected client that listed them (`client.callTool()`,
 * with its identity and session) + `formatResultForPlatform()`. A failed call
 * (`isError`) rejects with `ToolCallError` on every platform but raw. A name the
 * provider lists differently (`status.get_status` as `status_get_status`) is sent
 * to the server as its MCP name, by the name map the tools were formatted with. The catalog and `callTool` come
 * from one snapshot of one client, and each client keeps its names across a switch to another server and back.
 *
 * Supports multi-server via `options.server`.
 */

import { useCallback, useMemo, useReducer, useState } from 'react';

import {
  formatToolsForPlatform,
  providerToolNamesFor,
  type CallToolResult,
  type DirectClient,
  type LLMPlatform,
} from '@frontmcp/sdk';

import { useResolvedServer } from '../hooks/useResolvedServer';
import { formatToolCallResult } from './createToolHandler';
import type { FormattedToolResult, McpToolInfo, PlatformToolsMap, UseAIToolsResult } from './types';

type ProviderToolNames = ReturnType<typeof providerToolNamesFor>;

interface AIToolsOptions {
  server?: string;
}

/** What one client listed, for one platform: the catalog and the names `callTool` maps back come from it together. */
interface ToolCatalog<P extends LLMPlatform> {
  client: DirectClient | null;
  connected: boolean;
  tools: PlatformToolsMap[P] | null;
  names: ProviderToolNames | undefined;
  error: Error | null;
}

/** The provider names each client's tools were given, per platform: a server switched back to keeps its names. */
type ToolNameHistory = WeakMap<DirectClient, Map<LLMPlatform, ProviderToolNames>>;

function catalogFor<P extends LLMPlatform>(
  client: DirectClient | null,
  connected: boolean,
  toolInfos: { name: string; description?: string; inputSchema?: Record<string, unknown> }[],
  platform: P,
  history: ToolNameHistory,
): ToolCatalog<P> {
  const earlier = client ? history.get(client)?.get(platform) : undefined;
  // An empty catalog keeps the names: a tool listed again keeps the name a model may still call it by
  const empty: ToolCatalog<P> = { client, connected, tools: null, names: earlier, error: null };
  if (!connected) return empty;
  const mcpTools: McpToolInfo[] = toolInfos
    .filter((t): t is typeof t & { inputSchema: Record<string, unknown> } => t.inputSchema != null)
    .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  if (mcpTools.length === 0) return empty;
  try {
    const tools = mcpTools as Parameters<typeof formatToolsForPlatform>[0];
    const names = providerToolNamesFor(tools, platform, earlier);
    const formatted = formatToolsForPlatform(tools, platform, names) as PlatformToolsMap[P];
    if (client) history.set(client, new Map(history.get(client)).set(platform, names));
    return { client, connected, tools: formatted, names, error: null };
  } catch (err) {
    return { ...empty, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

const NO_TOOLS: never[] = [];

export function useAITools<P extends LLMPlatform>(platform: P, options?: AIToolsOptions): UseAIToolsResult<P> {
  const { entry } = useResolvedServer(options?.server);

  const client = entry?.client ?? null;
  const toolInfos = entry?.tools ?? NO_TOOLS;
  const status = entry?.status ?? 'idle';
  const connected = status === 'connected';

  const [history] = useState<ToolNameHistory>(() => new WeakMap());
  const catalog = useMemo(
    () => catalogFor(client, connected, toolInfos, platform, history),
    [client, connected, toolInfos, platform, history],
  );
  // A call's failure belongs to the catalog it ran on, so one still running after a switch never replaces another's
  const [callErrors] = useState(() => new WeakMap<ToolCatalog<LLMPlatform>, Error>());
  const [, noteCallError] = useReducer((count: number) => count + 1, 0);

  const callTool = useCallback(
    async (name: string, args?: Record<string, unknown>): Promise<FormattedToolResult> => {
      const { client: listedBy, connected: isConnected, names } = catalog;
      if (!isConnected || !listedBy) {
        throw new Error('FrontMCP not connected');
      }
      try {
        const mcpName = names ? names.toMcp(name) : name;
        const rawResult = await listedBy.callTool(mcpName, args);
        return formatToolCallResult(mcpName, rawResult as CallToolResult, platform);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        callErrors.set(catalog, error);
        noteCallError();
        throw error;
      }
    },
    [catalog, platform, callErrors],
  );

  return {
    tools: catalog.tools,
    callTool,
    loading: status !== 'connected' && status !== 'error',
    error: catalog.error ?? callErrors.get(catalog) ?? null,
  };
}
