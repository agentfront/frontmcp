/**
 * A CORS preflight is answered by the `http:request` flow's `answerPreflight` stage (#1842), on any path: hooks see it
 * and may change its answer, as a per-tenant origin list would.
 */
import 'reflect-metadata';

import * as http from 'node:http';

import { App, FlowHooksOf, LogLevel, Plugin, Tool, ToolContext, type FlowCtxOf } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const seen: string[] = [];

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

const HttpHook = FlowHooksOf('http:request');

/** Records each preflight, and allows the tenant origin the server's own list leaves out. */
@Plugin({ name: 'tenant-cors' })
class TenantCorsPlugin {
  @HttpHook.Did('resolveCors')
  allowTenant(ctx: FlowCtxOf<'http:request'>) {
    const answer = ctx.state.corsPreflight;
    if (!answer) return;
    const request = ctx.rawInput.request as { path: string; headers: Record<string, string | undefined> };
    seen.push(request.path);
    answer.headers['X-Preflight-Seen'] = 'yes';
    if (request.headers['origin'] === 'https://tenant.example') {
      answer.headers['Access-Control-Allow-Origin'] = 'https://tenant.example';
      answer.headers['Access-Control-Allow-Methods'] = 'POST';
    }
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], plugins: [TenantCorsPlugin] })
class DeskApp {}

describe('a CORS preflight on the http:request flow', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const handler = (await FrontMcpInstance.createHandler({
      info: { name: 'cors-preflight', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      auth: { mode: 'public' },
      http: {
        cors: { origin: ['https://app.example'] },
        // Listens on loopback for a server that pages of other sites reach
        security: { dnsRebindingProtection: { enabled: false } },
      },
    })) as http.RequestListener;
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    seen.length = 0;
  });

  const preflight = (path: string, origin: string) =>
    fetch(`${baseUrl}${path}`, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });

  it('answers an allowed origin with 204 and the CORS headers, after the hooks saw it', async () => {
    const response = await preflight('/', 'https://app.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(response.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(response.headers.get('x-preflight-seen')).toBe('yes');
    expect(seen).toEqual(['/']);
  });

  it('answers a refused origin with 204 and no Access-Control headers', async () => {
    const response = await preflight('/', 'https://evil.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('sends the answer a hook changed', async () => {
    const response = await preflight('/', 'https://tenant.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://tenant.example');
    expect(response.headers.get('access-control-allow-methods')).toBe('POST');
  });

  it('answers a preflight on another path from the same stage', async () => {
    const response = await preflight('/oauth/token', 'https://app.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(seen).toEqual(['/oauth/token']);
  });

  it('leaves the CORS headers of an actual request to the host', async () => {
    const response = await fetch(`${baseUrl}/healthz`, { headers: { origin: 'https://app.example' } });

    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(seen).toEqual([]);
  });
});
