/**
 * useAITools — generic hook that bridges FrontMCP tools to any AI SDK platform.
 *
 * Reads raw MCP tools from the ServerRegistry, formats them via
 * `formatToolsForPlatform()`, and provides a `callTool` handler that
 * executes through the connected client that listed them (`client.callTool()`,
 * with its identity and session) + `formatResultForPlatform()`. The catalog and
 * `callTool` come from one snapshot of one client.
 *
 * Supports multi-server via `options.server`.
 */

import { useCallback, useMemo, useReducer, useState } from 'react';

import { formatResultForPlatform, formatToolsForPlatform, type DirectClient, type LLMPlatform } from '@frontmcp/sdk';

import { useResolvedServer } from '../hooks/useResolvedServer';
import type { FormattedToolResult, McpToolInfo, PlatformToolsMap, UseAIToolsResult } from './types';

interface AIToolsOptions {
  server?: string;
}

/** What one client listed, for one platform. */
interface ToolCatalog<P extends LLMPlatform> {
  client: DirectClient | null;
  tools: PlatformToolsMap[P] | null;
  error: Error | null;
}

function catalogFor<P extends LLMPlatform>(
  client: DirectClient | null,
  connected: boolean,
  toolInfos: { name: string; description?: string; inputSchema?: Record<string, unknown> }[],
  platform: P,
): ToolCatalog<P> {
  const empty: ToolCatalog<P> = { client: connected ? client : null, tools: null, error: null };
  if (!connected) return empty;
  const mcpTools: McpToolInfo[] = toolInfos
    .filter((t): t is typeof t & { inputSchema: Record<string, unknown> } => t.inputSchema != null)
    .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  if (mcpTools.length === 0) return empty;
  try {
    const formatted = formatToolsForPlatform(mcpTools as Parameters<typeof formatToolsForPlatform>[0], platform);
    return { ...empty, tools: formatted as PlatformToolsMap[P] };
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

  const catalog = useMemo(
    () => catalogFor(client, connected, toolInfos, platform),
    [client, connected, toolInfos, platform],
  );
  // A call's failure belongs to the catalog it ran on, so one still running after a switch never replaces another's
  const [callErrors] = useState(() => new WeakMap<ToolCatalog<LLMPlatform>, Error>());
  const [, noteCallError] = useReducer((count: number) => count + 1, 0);

  const callTool = useCallback(
    async (name: string, args?: Record<string, unknown>): Promise<FormattedToolResult> => {
      if (!catalog.client) {
        throw new Error('FrontMCP not connected');
      }
      try {
        const rawResult = await catalog.client.callTool(name, args);
        return formatResultForPlatform(rawResult as Parameters<typeof formatResultForPlatform>[0], platform);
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
    loading: !connected && status !== 'error',
    error: callErrors.get(catalog) ?? catalog.error,
  };
}
