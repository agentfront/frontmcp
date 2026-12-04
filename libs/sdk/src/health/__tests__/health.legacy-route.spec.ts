/**
 * `health.enabled: false` and the legacy `GET /health`. Its documentation said `/health` stays, but all three
 * paths answered 404. `health.keepLegacyRoute: true` keeps it; unset, 1.x keeps the 404 and warns once at
 * startup; `false` keeps the 404 without the warning. On the Node server and on the fetch handler alike.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type * as net from 'node:net';

import {
  App,
  frontMcpMetadataSchema,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type HealthOptionsInterface,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const warnings: string[] = [];

@LogTransport({ name: 'LegacyHealthWarnings', description: 'Keeps the warnings for the test' })
class WarningTransport extends LogTransportInterface {
  log(rec: LogRecord): void {
    if (rec.level === LogLevel.Warn) warnings.push(String(rec.message));
  }
}

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'ops', name: 'Ops', tools: [PingTool] })
class OpsApp {}

const config = (health: HealthOptionsInterface) => ({
  info: { name: 'legacy-health', version: '1.0.0' },
  apps: [OpsApp],
  health,
  logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningTransport] },
});

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      })
      .on('error', reject);
  });
}

/** The status of each health path on a Node server started with these options. */
async function nodeStatuses(health: HealthOptionsInterface): Promise<Record<string, number>> {
  const original = http.Server.prototype.listen;
  const opened: http.Server[] = [];
  const listen = jest.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
    this: http.Server,
    ...args: unknown[]
  ) {
    opened.push(this);
    return original.apply(this, args as never);
  });
  const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse({ ...config(health), http: { port: 0 } }));
  try {
    await instance.ready;
    await instance.start();
  } finally {
    listen.mockRestore();
  }
  try {
    const { port } = opened[0].address() as net.AddressInfo;
    const statuses: Record<string, number> = {};
    for (const path of ['/health', '/healthz', '/readyz']) statuses[path] = await get(port, path);
    return statuses;
  } finally {
    await instance.shutdown();
  }
}

/** The status of each health path on the fetch handler built with these options. */
async function fetchStatuses(health: HealthOptionsInterface): Promise<Record<string, number>> {
  const handler = await FrontMcpInstance.createFetchHandler(config(health));
  const statuses: Record<string, number> = {};
  for (const path of ['/health', '/healthz', '/readyz']) {
    statuses[path] = (await handler(new Request(`http://localhost${path}`))).status;
  }
  return statuses;
}

describe.each([
  ['the Node server', nodeStatuses],
  ['the fetch handler', fetchStatuses],
])('health.enabled: false on %s', (_, statuses) => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it('by default answers 404 on /health too, and warns once that the default changes in 2.0', async () => {
    expect(await statuses({ enabled: false })).toEqual({ '/health': 404, '/healthz': 404, '/readyz': 404 });
    const said = warnings.filter((message) => message.includes('health.keepLegacyRoute'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('In 2.0 health.enabled: false keeps GET /health');
  });

  it('with keepLegacyRoute: true, keeps /health only, without the warning', async () => {
    expect(await statuses({ enabled: false, keepLegacyRoute: true })).toEqual({
      '/health': 200,
      '/healthz': 404,
      '/readyz': 404,
    });
    expect(warnings.filter((message) => message.includes('health.keepLegacyRoute'))).toEqual([]);
  });

  it('with keepLegacyRoute: false, answers 404 everywhere, without the warning', async () => {
    expect(await statuses({ enabled: false, keepLegacyRoute: false })).toEqual({
      '/health': 404,
      '/healthz': 404,
      '/readyz': 404,
    });
    expect(warnings.filter((message) => message.includes('health.keepLegacyRoute'))).toEqual([]);
  });
});
