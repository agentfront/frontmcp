/** `throttle.ipFilter` also decides for the routes the server answers itself: `/metrics` on both hosts. */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { ServerRequestTokens } from '../../common/tokens/server.tokens';
import { MetricsService } from '../../metrics/metrics.service';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler, type FetchHandlerCtx } from '../../transport/web-fetch-handler';
import { FrontMcpInstance } from '../front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function config(ipFilter: Record<string, unknown>): FrontMcpConfigInput {
  return {
    info: { name: 'metrics-ip-filter', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    metrics: { enabled: true, auth: 'public' },
    throttle: { enabled: true, ipFilter },
  } as FrontMcpConfigInput;
}

describe('throttle.ipFilter on /metrics', () => {
  describe('on the fetch handler', () => {
    const denied: FetchHandlerCtx = { remoteAddr: { hostname: '203.0.113.9' } };
    const allowed: FetchHandlerCtx = { remoteAddr: { hostname: '198.51.100.7' } };

    it('answers 403 to an address the filter denies, and the scrape to any other', async () => {
      const handler = await FrontMcpInstance.createFetchHandler(config({ denyList: ['203.0.113.0/24'] }));
      const scrape = (ctx: FetchHandlerCtx) => handler(new Request('http://localhost/metrics'), ctx);

      const refused = await scrape(denied);
      expect({ status: refused.status, body: await refused.json() }).toEqual({
        status: 403,
        body: { error: 'forbidden', message: 'Client IP rejected by ipFilter' },
      });
      expect((await scrape(allowed)).status).toBe(200);
    });

    it('answers 403 while there is a deny list and the runtime names no peer', async () => {
      const scrape = async (ipFilter: Record<string, unknown>) => {
        const handler = await FrontMcpInstance.createFetchHandler(config(ipFilter));
        return (await handler(new Request('http://localhost/metrics'))).status;
      };

      expect(await scrape({ denyList: ['203.0.113.0/24'] })).toBe(403);
      expect(await scrape({ allowList: ['203.0.113.0/24'] })).toBe(200);
    });

    it('hands the Worker env to the ip filter of /metrics, as to the other HTTP flows', async () => {
      const instance = await FrontMcpInstance.createForGraph(config({ denyList: ['203.0.113.0/24'] }));
      try {
        const scope = instance.getScopes()[0] as Scope;
        const runFlow = jest.spyOn(scope, 'runFlow');
        const env = { METRICS_KV: { name: 'kv' } };

        const metricsConfig = { enabled: true, auth: 'public' as const };
        const metrics = {
          service: new MetricsService(metricsConfig, undefined, { snapshotSource: () => [] }),
          config: metricsConfig,
        };
        await createWebFetchHandler(scope, { metrics })(new Request('http://localhost/metrics'), allowed, env);

        const ipFilterCall = runFlow.mock.calls.find(([name]) => name === 'http:ip-filter');
        const request = (ipFilterCall?.[1] as { request: Record<symbol, unknown> }).request;
        expect(request[ServerRequestTokens.webEnv]).toBe(env);
      } finally {
        await instance.shutdown();
      }
    });
  });

  describe('on the Node handler', () => {
    async function statusOfMetrics(ipFilter: Record<string, unknown>): Promise<number> {
      const handler = (await FrontMcpInstance.createHandler(config(ipFilter))) as http.RequestListener;
      const server = http.createServer(handler);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/metrics`);
        await response.body?.cancel();
        return response.status;
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    it('answers 403 to a peer the filter denies', async () => {
      expect(await statusOfMetrics({ denyList: LOOPBACK })).toBe(403);
    });

    it('serves the scrape to a peer on the allow list', async () => {
      expect(await statusOfMetrics({ allowList: LOOPBACK, defaultAction: 'deny' })).toBe(200);
    });
  });
});
