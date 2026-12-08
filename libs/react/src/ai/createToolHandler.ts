/**
 * createToolCallHandler — non-React utility for vanilla JS usage.
 */

import {
  formatResultForPlatform,
  ToolCallError,
  type CallToolResult,
  type DirectMcpServer,
  type LLMPlatform,
} from '@frontmcp/sdk';
import type { CallToolFn } from '@frontmcp/utils';

import type { FormattedToolResult } from './types';

export interface ToolCallHandler {
  callTool: CallToolFn;
}

/**
 * A tool result in the shape `platform` takes. Every format but raw has no place for `isError`, so a failed call
 * rejects with `ToolCallError`, which holds the whole result; raw returns it as it is.
 */
export function formatToolCallResult(name: string, result: CallToolResult, platform: LLMPlatform): FormattedToolResult {
  if (result.isError && platform !== 'raw') throw new ToolCallError(name, result);
  return formatResultForPlatform(result, platform);
}

export function createToolCallHandler(server: DirectMcpServer, platform: LLMPlatform): ToolCallHandler {
  return {
    callTool: async (name: string, args?: Record<string, unknown>): Promise<FormattedToolResult> =>
      formatToolCallResult(name, await server.callTool(name, args), platform),
  };
}
