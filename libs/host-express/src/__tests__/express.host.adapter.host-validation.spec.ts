/**
 * DNS-rebinding protection on the Express host: an explicit allow-list refuses a Host it does not name before any
 * route runs, and a host that adopts the node:http listener's check enforces that check instead of its own.
 */
import * as http from 'node:http';

import { ExpressHostAdapter } from '../express.host.adapter';

const noKeepAlive = { agent: false } as const;

async function serve(adapter: ExpressHostAdapter): Promise<{ port: number; close: () => Promise<void> }> {
  adapter.registerRoute(
    'GET',
    '/ping',
    (_req: unknown, res: { status(code: number): { json(body: unknown): void } }) => {
      res.status(200).json({ ok: true });
    },
  );
  const server = http.createServer(adapter.getHandler() as http.RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function statusFor(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/ping', headers: { host }, ...noKeepAlive }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
      .on('error', reject);
  });
}

describe('ExpressHostAdapter host validation', () => {
  it('refuses a Host the explicit allow-list does not name, and serves one it names', async () => {
    const adapter = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { enabled: true, allowedHosts: ['api.example.com'] } },
    });
    const { port, close } = await serve(adapter);
    try {
      expect(await statusFor(port, 'evil.example.net')).toBe(403);
      expect(await statusFor(port, 'api.example.com')).toBe(200);
    } finally {
      await close();
    }
  });

  it('enforces the check it adopts from the node:http listener, in place of its own', async () => {
    const adapter = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { enabled: true, allowedHosts: ['api.example.com'] } },
    });
    adapter.adoptHostValidation((_req, res) => {
      (res as unknown as http.ServerResponse).writeHead(421).end();
    });
    const { port, close } = await serve(adapter);
    try {
      expect(await statusFor(port, 'api.example.com')).toBe(421);
    } finally {
      await close();
    }
  });

  it('serves every Host once it adopts no check', async () => {
    const adapter = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { enabled: true, allowedHosts: ['api.example.com'] } },
    });
    adapter.adoptHostValidation(undefined);
    const { port, close } = await serve(adapter);
    try {
      expect(await statusFor(port, 'evil.example.net')).toBe(200);
    } finally {
      await close();
    }
  });

  it('hands the Express app to a caller that wants a Node request listener', () => {
    const adapter = new ExpressHostAdapter();

    expect(adapter.getRequestListener()).toBe(adapter.getHandler());
  });

  it('has no loopback names before it listens', () => {
    expect(new ExpressHostAdapter().loopbackNames()).toBeUndefined();
  });
});
