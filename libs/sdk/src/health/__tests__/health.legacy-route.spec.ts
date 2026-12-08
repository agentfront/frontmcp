/**
 * `health.enabled: false` and the legacy `GET /health`. `/health` stays by default (BC2-021), answering
 * `{ status: 'ok' }`, while `/healthz` and `/readyz` answer 404; `health.keepLegacyRoute: false` turns it off too,
 * as 1.x did. No warning either way. Only a GET is a probe. On the Node server and on the fetch handler alike.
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

function send(port: number, path: string, method: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path, method }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      })
      .on('error', reject)
      .end();
  });
}

/** The status of each health path on a Node server started with these options. */
async function nodeStatuses(health: HealthOptionsInterface, method = 'GET'): Promise<Record<string, number>> {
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
    for (const path of ['/health', '/healthz', '/readyz']) statuses[path] = await send(port, path, method);
    return statuses;
  } finally {
    await instance.shutdown();
  }
}

/** The status of each health path on the fetch handler built with these options. */
async function fetchStatuses(health: HealthOptionsInterface, method = 'GET'): Promise<Record<string, number>> {
  const handler = await FrontMcpInstance.createFetchHandler(config(health));
  const statuses: Record<string, number> = {};
  for (const path of ['/health', '/healthz', '/readyz']) {
    statuses[path] = (await handler(new Request(`http://localhost${path}`, { method }))).status;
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

  it('by default keeps /health only, without a warning', async () => {
    expect(await statuses({ enabled: false })).toEqual({ '/health': 200, '/healthz': 404, '/readyz': 404 });
    expect(warnings.filter((message) => message.includes('keepLegacyRoute'))).toEqual([]);
  });

  it('with keepLegacyRoute: true, keeps /health only', async () => {
    expect(await statuses({ enabled: false, keepLegacyRoute: true })).toEqual({
      '/health': 200,
      '/healthz': 404,
      '/readyz': 404,
    });
  });

  it('with keepLegacyRoute: false, answers 404 everywhere, without the warning', async () => {
    expect(await statuses({ enabled: false, keepLegacyRoute: false })).toEqual({
      '/health': 404,
      '/healthz': 404,
      '/readyz': 404,
    });
    expect(warnings.filter((message) => message.includes('keepLegacyRoute'))).toEqual([]);
  });

  it('answers the probes to GET only: a POST goes on to the routes, which have none here', async () => {
    expect(await statuses({ enabled: false }, 'POST')).toEqual({ '/health': 404, '/healthz': 404, '/readyz': 404 });
    expect(await statuses({}, 'POST')).toEqual({ '/health': 404, '/healthz': 404, '/readyz': 404 });
  });
});
