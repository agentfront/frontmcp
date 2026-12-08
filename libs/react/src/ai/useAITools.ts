/**
 * useAITools — generic hook that bridges FrontMCP tools to any AI SDK platform.
 *
 * Reads raw MCP tools from the ServerRegistry, formats them via
 * `formatToolsForPlatform()`, and provides a `callTool` handler that
 * executes through the connected client that listed them (`client.callTool()`,
 * with its identity and session) + `formatResultForPlatform()`. A failed call
 * (`isError`) rejects with `ToolCallError` on every platform but raw. A name the
 * provider lists differently (`status.get_status` as `status_get_status`) is sent
 * to the server as its MCP name, by the name map the tools were formatted with.
 *
 * Supports multi-server via `options.server`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { formatToolsForPlatform, providerToolNamesFor, type CallToolResult, type LLMPlatform } from '@frontmcp/sdk';

import { useResolvedServer } from '../hooks/useResolvedServer';
import { formatToolCallResult } from './createToolHandler';
import type { FormattedToolResult, McpToolInfo, PlatformToolsMap, UseAIToolsResult } from './types';

type ProviderToolNames = ReturnType<typeof providerToolNamesFor>;

interface AIToolsOptions {
  server?: string;
}

export function useAITools<P extends LLMPlatform>(platform: P, options?: AIToolsOptions): UseAIToolsResult<P> {
  const { entry } = useResolvedServer(options?.server);

  const client = entry?.client ?? null;
  const toolInfos = entry?.tools ?? [];
  const status = entry?.status ?? 'idle';

  const [formattedTools, setFormattedTools] = useState<PlatformToolsMap[P] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  // The provider names of the tools one client listed, for the hook's platform: a name keeps its tool across refreshes
  const names = useRef<{ platform: LLMPlatform; client: typeof client; map: ProviderToolNames } | undefined>(undefined);

  useEffect(() => {
    // An empty catalog keeps the names: a tool listed again keeps the name a model may still call it by
    if (status !== 'connected' || toolInfos.length === 0) {
      setFormattedTools(null);
      setLoading(status !== 'connected' && status !== 'error');
      return;
    }

    try {
      const mcpTools: McpToolInfo[] = toolInfos
        .filter((t): t is typeof t & { inputSchema: Record<string, unknown> } => t.inputSchema != null)
        .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
      if (mcpTools.length === 0) {
        setFormattedTools(null);
        setLoading(false);
        return;
      }
      const tools = mcpTools as Parameters<typeof formatToolsForPlatform>[0];
      const earlier =
        names.current?.platform === platform && names.current.client === client ? names.current.map : undefined;
      const map = providerToolNamesFor(tools, platform, earlier);
      names.current = { platform, client, map };
      const formatted = formatToolsForPlatform(tools, platform, map) as PlatformToolsMap[P];
      setFormattedTools(formatted);
      setLoading(false);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setLoading(false);
    }
  }, [toolInfos, platform, status, client]);

  const callTool = useCallback(
    async (name: string, args?: Record<string, unknown>): Promise<FormattedToolResult> => {
      if (status !== 'connected' || !client) {
        throw new Error('FrontMCP not connected');
      }
      try {
        const listed = names.current;
        const mcpName = listed?.platform === platform && listed.client === client ? listed.map.toMcp(name) : name;
        const rawResult = await client.callTool(mcpName, args);
        return formatToolCallResult(mcpName, rawResult as CallToolResult, platform);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        throw error;
      }
    },
    [client, status, platform],
  );

  return { tools: formattedTools, callTool, loading, error };
}
