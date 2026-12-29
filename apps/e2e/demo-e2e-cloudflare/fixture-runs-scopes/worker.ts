// Two apps, one with a scope of its own. The decorated Worker serves both; the runs of both go on in the object class of
// `createEdgeMcp()`. The task store is of the type that the STORE_TYPE variable names.
import './serverless';
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createDecoratedWorker, createEdgeMcp } from '@frontmcp/edge';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

const { STORE_TYPE: type } = env as unknown as { STORE_TYPE: 'cloudflare-d1' };

@Tool({
  name: 'export',
  description: 'Answers which app ran it',
  inputSchema: {},
  outputSchema: { app: z.string() },
  execution: { taskSupport: 'required' },
})
class DeskExportTool extends ToolContext {
  async execute() {
    return { app: 'desk' };
  }
}

@Tool({
  name: 'export',
  description: 'Answers which app ran it',
  inputSchema: {},
  outputSchema: { app: z.string() },
  execution: { taskSupport: 'required' },
})
class ArchiveExportTool extends ToolContext {
  async execute() {
    return { app: 'archive' };
  }
}

@App({ id: 'desk', name: 'desk', tools: [DeskExportTool] })
class DeskApp {}

@App({ id: 'archive', name: 'archive', tools: [ArchiveExportTool], standalone: true })
class ArchiveApp {}

const config = {
  info: { name: 'cf-runs-scopes-fixture', version: '1.0.0' },
  apps: [DeskApp, ArchiveApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static' as const, tokens: ['desk-key'] },
  tasks: { storage: { type }, defaultPollIntervalMs: 200 },
};

@FrontMcp(config)
export class Server {}

/** As a built Worker does: the server reads its secrets from `process.env`. */
const bridgeEnv = (bindings: unknown) => {
  for (const [name, value] of Object.entries(bindings as Record<string, unknown>)) {
    if (typeof value === 'string') process.env[name] = value;
  }
};

const worker = createDecoratedWorker({ runs: {}, bridgeEnv });

export default {
  fetch(request: Request, bindings: unknown, ctx: unknown) {
    bridgeEnv(bindings);
    return worker.fetch(request, bindings, ctx);
  },
};

const mcp = createEdgeMcp({ ...config, runs: {} });
export const FrontMcpStore = mcp.StorageDurableObject;
export const FrontMcpRun = mcp.RunDurableObject;
