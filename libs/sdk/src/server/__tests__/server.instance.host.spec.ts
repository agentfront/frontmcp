// The host a server runs on: the built-in node:http host, or the Express host through hostFactory (#1582).
import * as http from 'node:http';

import 'reflect-metadata';

import { App } from '../../common';
import { HttpHostFeatureError } from '../../errors/transport.errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { hostKit } from '../adapters/base.host.adapter';
import { FrontMcpServerInstance } from '../server.instance';

@App({ id: 'empty', name: 'Empty' })
class EmptyApp {}

function serverWithLog(prepare = true) {
  const log = { warn: jest.fn(), info: jest.fn() };
  const server = new FrontMcpServerInstance({ port: 0, entryPath: '' });
  server.setLogger(log);
  if (prepare) server.prepare();
  return { server, log };
}

async function get(listener: http.RequestListener, path: string, init?: RequestInit): Promise<number> {
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, init);
    await response.text();
    return response.status;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('FrontMcpServerInstance hosts', () => {
  it('returns the request listener from getHandler() and says nothing', async () => {
    const { server, log } = serverWithLog();

    const handler = server.getHandler() as http.RequestListener & { use?: unknown };

    expect(handler).toBe(server.getRequestListener());
    expect(handler.use).toBeUndefined();
    expect(await get(handler, '/health')).toBe(200);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('stays on the built-in host with Express installed, and serves on the Express host through hostFactory', () => {
    const builtIn = new FrontMcpServerInstance({ port: 0, entryPath: '' });
    const onExpress = new FrontMcpServerInstance({
      port: 0,
      entryPath: '',
      hostFactory: (_config, options) => new (hostKit().loadExpressHost().ExpressHostAdapter)(options),
    });

    expect(builtIn.host.constructor.name).toBe('NodeHttpHostAdapter');
    expect(onExpress.host.constructor.name).toBe('ExpressHostAdapter');
    expect(typeof (onExpress.getHandler() as { use?: unknown }).use).toBe('function');
  });

  it('createHandler() returns a request listener that serves the MCP endpoint', async () => {
    const handler = (await FrontMcpInstance.createHandler({
      info: { name: 'listener', version: '1.0.0' },
      apps: [EmptyApp],
    })) as http.RequestListener & { use?: unknown };

    expect(handler.use).toBeUndefined();
    expect(await get(handler, '/health')).toBe(200);
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'listener', version: '1' } },
    };
    expect(
      await get(handler, '/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(initialize),
      }),
    ).toBe(200);
  });

  it('createRequestListener() returns a Node request listener with no notice', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const listener = await FrontMcpInstance.createRequestListener({
      info: { name: 'listener', version: '1.0.0' },
      apps: [EmptyApp],
    });

    expect((listener as { use?: unknown }).use).toBeUndefined();
    expect(await get(listener, '/health')).toBe(200);
    expect(warn.mock.calls.filter((args) => args.some((arg) => String(arg).includes('Express')))).toEqual([]);
    warn.mockRestore();
  });

  it('createRequestListener() returns a working listener with serve: false (#1619)', async () => {
    const listener = await FrontMcpInstance.createRequestListener({
      info: { name: 'library', version: '1.0.0' },
      apps: [EmptyApp],
      serve: false,
    });

    expect(await get(listener, '/health')).toBe(200);
    await listener.close();
  });

  it('createHandler() returns a working handler with serve: false (#1619)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const handler = await FrontMcpInstance.createHandler({
      info: { name: 'library', version: '1.0.0' },
      apps: [EmptyApp],
      serve: false,
    });

    expect(typeof handler).toBe('function');
    expect(await get(handler as http.RequestListener, '/health')).toBe(200);
    warn.mockRestore();
  });

  it("createRequestListener()'s close() shuts the server down once, running its providers' onShutdown()", async () => {
    const onShutdown = jest.fn();
    const listener = await FrontMcpInstance.createRequestListener({
      info: { name: 'closing', version: '1.0.0' },
      apps: [EmptyApp],
      providers: [{ provide: Symbol('ShutdownProbe'), useValue: { onShutdown } }],
    });

    await Promise.all([listener.close(), listener.close()]);

    expect(onShutdown).toHaveBeenCalledTimes(1);
  });

  it('createRequestListener() shuts the server down when its host has no request listener', async () => {
    const shutdown = jest.spyOn(FrontMcpInstance.prototype, 'shutdown');
    const host = {
      prepare: jest.fn(),
      registerRoute: jest.fn(),
      registerMiddleware: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      getHandler: jest.fn(),
    };

    await expect(
      FrontMcpInstance.createRequestListener({
        info: { name: 'no-listener', version: '1.0.0' },
        apps: [EmptyApp],
        http: { hostFactory: host },
      }),
    ).rejects.toBeInstanceOf(HttpHostFeatureError);
    expect(shutdown).toHaveBeenCalledTimes(1);
    shutdown.mockRestore();
  });

  it('shuts the server down when its host fails to prepare, also with serve: false', async () => {
    const shutdown = jest.spyOn(FrontMcpInstance.prototype, 'shutdown');
    const failure = new Error('the host could not prepare');
    const host = {
      prepare: jest.fn(() => {
        throw failure;
      }),
      registerRoute: jest.fn(),
      registerMiddleware: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      getHandler: jest.fn(),
    };

    await expect(
      FrontMcpInstance.createHandler({
        info: { name: 'unprepared', version: '1.0.0' },
        apps: [EmptyApp],
        serve: false,
        http: { hostFactory: host },
      }),
    ).rejects.toBe(failure);
    expect(shutdown).toHaveBeenCalledTimes(1);
    shutdown.mockRestore();
  });
});
