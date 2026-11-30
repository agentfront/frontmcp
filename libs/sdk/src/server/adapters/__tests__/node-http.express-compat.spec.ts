// The end of the node:http host's stack answers an error with its status text, never its stack.
import * as http from 'node:http';

import { finalHandler } from '../node-http/express-compat';
import type { NativeRequest, NativeResponse } from '../node-http/router';
import { send } from './node-http.host.parity';

describe('finalHandler', () => {
  let server: http.Server;
  let failWith: unknown;
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    server = http.createServer((req, res) =>
      finalHandler(req as NativeRequest, res as NativeResponse, 'development')(failWith),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    errorLog.mockRestore();
  });

  const answer = async (error: unknown) => {
    failWith = error;
    return send((server.address() as { port: number }).port, { method: 'GET', path: '/somewhere' });
  };

  it('answers a failure with its status text, and logs its stack', async () => {
    const error = new Error('failed at /home/app/server.js');

    const { status, body } = await answer(error);

    expect(status).toBe(500);
    expect(body).toContain('<pre>Internal Server Error</pre>');
    expect(body).not.toContain('/home/app');
    await new Promise((resolve) => setImmediate(resolve));
    expect(errorLog).toHaveBeenCalledWith(error.stack);
  });

  it('answers a client error marked expose with its own message', async () => {
    const { status, body } = await answer(Object.assign(new Error('bad input'), { status: 400, expose: true }));

    expect(status).toBe(400);
    expect(body).toContain('<pre>bad input</pre>');
    expect(body).not.toContain('    at ');
  });

  it('answers a client error not marked expose with its status text', async () => {
    const { status, body } = await answer(Object.assign(new Error('internal detail'), { status: 400 }));

    expect(status).toBe(400);
    expect(body).toContain('<pre>Bad Request</pre>');
  });

  it('answers 404 when nothing answered', async () => {
    const { status, body } = await answer(undefined);

    expect(status).toBe(404);
    expect(body).toContain('Cannot GET /somewhere');
  });
});
