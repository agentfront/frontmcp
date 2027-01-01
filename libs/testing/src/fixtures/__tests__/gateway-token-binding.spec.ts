/**
 * Fixture tokens for a gateway-mode server must carry the `iss` and `aud` that
 * server mints (#269). Its issuer includes `http.entryPath`, so a fixture that
 * used the bare server URL as `iss` minted tokens every server with an entry
 * path refused.
 */
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { gatewayTokenBinding, serverNameOf } from '../gateway-token-binding';

describe('gatewayTokenBinding', () => {
  it('uses the server URL for a server mounted at the root', () => {
    expect(gatewayTokenBinding('http://localhost:3000')).toEqual({
      issuer: 'http://localhost:3000',
      audience: 'http://localhost:3000',
    });
  });

  it('puts the entry path in the issuer as well as the audience', () => {
    expect(gatewayTokenBinding('http://localhost:3000', '/mcp')).toEqual({
      issuer: 'http://localhost:3000/mcp',
      audience: 'http://localhost:3000/mcp',
    });
  });

  it.each(['mcp', '/mcp/', '//mcp//'])('normalizes the entry path %p as the server does', (entryPath) => {
    expect(gatewayTokenBinding('http://localhost:3000/', entryPath).issuer).toBe('http://localhost:3000/mcp');
  });

  it.each(['', '/'])('treats %p as the root', (entryPath) => {
    expect(gatewayTokenBinding('http://localhost:3000/', entryPath).issuer).toBe('http://localhost:3000');
  });
});

describe('serverNameOf', () => {
  let server: Server | undefined;

  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  async function serving(body: string): Promise<string> {
    const started = createServer((request, response) => {
      response.statusCode = request.url === '/health' ? 200 : 404;
      response.end(body);
    });
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
  }

  it('is the name the server tells at /health', async () => {
    const url = await serving(JSON.stringify({ status: 'ok', server: { name: 'desk', version: '1.0.0' } }));

    expect(await serverNameOf(url)).toBe('desk');
    expect(await serverNameOf(`${url}/`)).toBe('desk');
  });

  it.each([
    ['tells no name', JSON.stringify({ status: 'ok' })],
    ['answers something else than JSON', 'ok'],
    ['answers null', 'null'],
  ])('is undefined when the server %s', async (_case, body) => {
    expect(await serverNameOf(await serving(body))).toBeUndefined();
  });
});
