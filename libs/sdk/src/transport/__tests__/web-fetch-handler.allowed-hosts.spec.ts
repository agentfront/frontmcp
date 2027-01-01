/** The hosts a fetch handler answers: `allowedHosts`, else `FRONTMCP_ALLOWED_HOSTS`, as on the Node hosts. */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler, type FetchHandlerCtx } from '../web-fetch-handler';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const LOOPBACK_PEER: FetchHandlerCtx = { remoteAddr: { hostname: '127.0.0.1' } };

describe('web-fetch handler: allowed hosts', () => {
  const instances: FrontMcpInstance[] = [];
  const previous = process.env['FRONTMCP_ALLOWED_HOSTS'];

  afterEach(async () => {
    if (previous === undefined) delete process.env['FRONTMCP_ALLOWED_HOSTS'];
    else process.env['FRONTMCP_ALLOWED_HOSTS'] = previous;
    await Promise.all(instances.splice(0).map((instance) => instance.shutdown()));
  });

  /** The status `/healthz` answers a `GET` with under each host. */
  async function statuses(
    urls: string[],
    dnsRebindingProtection?: Record<string, unknown>,
    ctx?: FetchHandlerCtx,
  ): Promise<number[]> {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'allowed-hosts', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      ...(dnsRebindingProtection && { http: { security: { dnsRebindingProtection } } }),
    } as never);
    instances.push(instance);
    const handler = createWebFetchHandler(instance.getScopes()[0] as Scope);
    const answers = await Promise.all(urls.map((url) => handler(new Request(`${url}/healthz`), ctx)));
    return answers.map(({ status }) => status);
  }

  it('answers the hosts of FRONTMCP_ALLOWED_HOSTS only', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com, api.example.com:8443';

    const urls = ['https://mcp.example.com', 'https://api.example.com:8443', 'https://www.example.com'];
    expect(await statuses(urls)).toEqual([200, 200, 403]);
  });

  it('answers a listed IP address, however the list spells it', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = '[0:0:0:0:0:0:0:1], 127.1:8787';

    expect(await statuses(['http://[::1]', 'http://127.0.0.1:8787', 'http://127.0.0.1:9000'])).toEqual([200, 200, 403]);
  });

  it('takes the allowedHosts option before the variable', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';

    const urls = ['https://mcp.example.com', 'https://desk.example.com'];
    expect(await statuses(urls, { allowedHosts: ['desk.example.com'] })).toEqual([403, 200]);
  });

  it('checks no host while the protection is off', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';

    expect(await statuses(['https://www.example.com'], { enabled: false })).toEqual([200]);
  });

  it('answers a local caller under the named hosts in place of the loopback names', async () => {
    const urls = ['http://localhost:8787', 'http://mcp.example.com'];
    expect(await statuses(urls, undefined, LOOPBACK_PEER)).toEqual([200, 403]);

    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';
    expect(await statuses(urls, undefined, LOOPBACK_PEER)).toEqual([403, 200]);
  });

  it('reads an empty allowedHosts as no list, beside configured origins too', async () => {
    const urls = ['https://www.example.com'];
    expect(await statuses(urls, { allowedHosts: [], allowedOrigins: ['https://app.example.com'] })).toEqual([200]);
  });
});
