// A Worker whose traces and logs go to an OTLP collector, at `OTEL_EXPORTER_OTLP_ENDPOINT`.
import 'reflect-metadata';

import * as sdkTrace from '@opentelemetry/sdk-trace';
import { env } from 'cloudflare:workers';

import { createEdgeMcp, type EdgeMcpConfig } from '@frontmcp/edge';
import * as observability from '@frontmcp/observability';
import { app, registerOptionalModule, Tool, ToolContext, z } from '@frontmcp/sdk';

registerOptionalModule('@frontmcp/observability', observability);
registerOptionalModule('@opentelemetry/sdk-trace', sdkTrace);

const { COLLECTOR_KEY } = env as unknown as { COLLECTOR_KEY: string };

@Tool({ name: 'order', inputSchema: { item: z.string() } })
class OrderTool extends ToolContext {
  async execute({ item }: { item: string }) {
    this.logger.warn('order placed', { item, password: 'not-for-the-collector' });
    return { placed: true };
  }
}

const mcp = createEdgeMcp({
  info: { name: 'otlp', version: '1.0.0' },
  apps: [app({ name: 'shop', tools: [OrderTool] })],
  auth: { mode: 'public' },
  observability: {
    tracing: true,
    logging: {
      sinks: [{ type: 'otlp', headers: { 'x-collector-key': COLLECTOR_KEY } }],
      redactFields: ['password'],
    },
  },
  tasks: { enabled: false },
  sessions: {},
} as EdgeMcpConfig);

export default mcp;
export const FrontMcpSession = mcp.SessionDurableObject;
