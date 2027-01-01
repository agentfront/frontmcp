import { CallToolRequestSchema, type CallToolRequest, type CallToolResult } from '@frontmcp/protocol';

import { requestTextForLog } from '../../logger/request-text';
import { toolCallRefusal } from '../../tool/tool-call-gate';
import { toolCallErrorResult } from './call-tool-error.utils';
import { answerClientOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function callToolRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<CallToolRequest, CallToolResult> {
  const logger = scope.logger.child('call-tool-request-handler');

  return {
    requestSchema: CallToolRequestSchema,
    handler: async (request: CallToolRequest, ctx) => {
      const toolName = request.params?.name || 'unknown';
      logger.info(`tools/call: ${requestTextForLog(toolName)}`);
      const start = Date.now();

      try {
        // Issue #417 — tag the call ctx with the surface the request arrived on
        // (`'mcp'`, or `'cli'` for a CLI build's in-process client) so the tool
        // flow answers a tool whose `availableWhen.surface` excludes it like an
        // unknown tool.
        const taggedCtx = withMcpSurface(scope, ctx as Record<string, unknown>);
        // An unknown or hidden tool is a protocol error answered here, before any flow or app hook runs (#1704)
        const refusal = await toolCallRefusal(scope, {
          name: toolName,
          args: request.params?.arguments,
          requestMeta: request.params?._meta,
          ctx: taggedCtx,
        });
        if (refusal) throw refusal;
        const result = await scope.runFlowForOutput('tools:call-tool', { request, ctx: taggedCtx });
        logger.verbose('tools/call completed', { tool: requestTextForLog(toolName), durationMs: Date.now() - start });
        return result;
      } catch (e) {
        const protocolVersion = (ctx as { protocolVersion?: unknown }).protocolVersion;
        const client = answerClientOf(ctx, scope.notifications);
        return toolCallErrorResult(e, {
          toolName,
          logger,
          ...(typeof protocolVersion === 'string' ? { protocolVersion } : {}),
          ...(client ? { client } : {}),
        });
      }
    },
  } satisfies McpHandler<CallToolRequest, CallToolResult>;
}
