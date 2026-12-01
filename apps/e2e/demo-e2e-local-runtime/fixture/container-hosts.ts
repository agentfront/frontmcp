/**
 * Two hosts in one process on one container (#1356): an HTTP server started with `FrontMcpInstance.bootstrap()` and a
 * direct server, both with `{ container }`. Each calls `bump`, which counts in one `Tally` the container built; the
 * container's duty runs once a server serves. Then both shut down, and the container is disposed.
 */
import 'reflect-metadata';

import {
  App,
  createContainer,
  Duty,
  FrontMcpInstance,
  LogLevel,
  Provider,
  Tool,
  ToolContext,
  type OnShutdown,
} from '@frontmcp/sdk';
import { McpTestClient } from '@frontmcp/testing';

import { report, requiredEnv, runWorker } from './worker-protocol';

export interface ContainerHostsResult {
  built: number;
  viaHttp: { count: number; pid: number };
  viaDirect: { count: number; pid: number };
  dutyRan: boolean;
  shutdownsBeforeDispose: number;
  shutdowns: number;
}

let built = 0;
let shutdowns = 0;
let dutyRuns = 0;

@Provider({ name: 'tally' })
class Tally implements OnShutdown {
  count = 0;
  constructor() {
    built++;
  }
  onShutdown() {
    shutdowns++;
  }
}

@Tool({ name: 'bump', inputSchema: {} })
class BumpTool extends ToolContext {
  async execute() {
    return { count: ++this.get(Tally).count, pid: process.pid };
  }
}

@Duty({ name: 'beat', every: 200, scope: 'machine', leaseMs: 3_000 })
class BeatDuty {
  run(): void {
    dutyRuns++;
  }
}

@App({ name: 'Tally', tools: [BumpTool], providers: [BeatDuty] })
class TallyApp {}

async function bumpOverHttp(port: number): Promise<{ count: number; pid: number }> {
  const client = await McpTestClient.create({ baseUrl: `http://127.0.0.1:${port}`, entryPath: '/mcp' })
    .withPublicMode()
    .withClientInfo({ name: 'container-hosts', version: '1.0.0' })
    .buildAndConnect();
  try {
    return (await client.tools.call('bump', {})).raw.structuredContent as { count: number; pid: number };
  } finally {
    await client.disconnect();
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

runWorker(async () => {
  const info = { name: 'container-hosts', version: '1.0.0' };
  const logging = { level: LogLevel.Off, enableConsole: false };
  const container = await createContainer({ providers: [Tally], apps: [TallyApp], logging, info });
  const port = Number(requiredEnv('PORT'));

  const http = await FrontMcpInstance.bootstrap({
    info,
    apps: [TallyApp],
    http: { port, entryPath: '/mcp' },
    auth: { mode: 'public' },
    logging,
    container,
  });
  const direct = await FrontMcpInstance.createDirect({ info, apps: [TallyApp], logging, container });

  const viaHttp = await bumpOverHttp(port);
  const viaDirect = (await direct.callTool('bump', {})).structuredContent as { count: number; pid: number };
  await until(() => dutyRuns > 0, 'the duty to run');

  await http?.shutdown();
  await direct.dispose();
  const shutdownsBeforeDispose = shutdowns;
  await container.dispose();
  report({
    built,
    viaHttp,
    viaDirect,
    dutyRan: dutyRuns > 0,
    shutdownsBeforeDispose,
    shutdowns,
  } satisfies ContainerHostsResult);
  process.exit(0);
});
