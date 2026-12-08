// A server serves, CORS included, when express and cors are missing: the built-in host needs neither (#1582).
import * as http from 'node:http';

import { HttpHostFeatureError } from '../../errors/transport.errors';
import { sdkHttpHandler } from '../sdk-http-handler';
import { FrontMcpServerInstance } from '../server.instance';

jest.mock('express', () => {
  throw Object.assign(new Error("Cannot find module 'express'"), { code: 'MODULE_NOT_FOUND' });
});
jest.mock('cors', () => {
  throw Object.assign(new Error("Cannot find module 'cors'"), { code: 'MODULE_NOT_FOUND' });
});

describe('a server without the HTTP packages installed', () => {
  it('serves its routes and JSON bodies on the built-in host', async () => {
    const instance = new FrontMcpServerInstance({ port: 0, entryPath: '' });
    instance.registerRoute(
      'POST',
      '/echo',
      sdkHttpHandler(async (req, res) => {
        res.status(201).send(JSON.stringify(req.body));
      }),
    );
    instance.prepare();
    const server = http.createServer(instance.getRequestListener() as http.RequestListener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const health = await fetch(`${base}/health`);
      const echo = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      const tooLarge = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 'x'.repeat(5 * 1024 * 1024) }),
      });

      expect(health.status).toBe(200);
      expect(echo.status).toBe(201);
      expect(echo.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(await echo.text()).toBe('{"a":1}');
      expect(tooLarge.status).toBe(413);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('answers CORS without the cors package', async () => {
    const instance = new FrontMcpServerInstance({ port: 0, entryPath: '', cors: { origin: ['https://app.example'] } });
    instance.prepare();
    const server = http.createServer(instance.getRequestListener() as http.RequestListener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const preflight = await fetch(`${base}/health`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
      });

      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example');
      expect(preflight.headers.get('access-control-max-age')).toBe('300');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('names the package http.userContent needs', async () => {
    const instance = new FrontMcpServerInstance({ port: 0, entryPath: '', userContent: { root: __dirname } } as never);
    jest.spyOn(instance.host, 'start').mockResolvedValue(undefined);

    await expect(instance.start()).rejects.toThrow(/http\.userContent .*npm i @frontmcp\/host-express express cors/);
  });
});
