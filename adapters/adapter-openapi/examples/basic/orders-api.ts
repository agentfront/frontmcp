import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const ORDERS: Record<string, { id: string; status: string }> = {
  'O-1': { id: 'O-1', status: 'shipped' },
  'O-2': { id: 'O-2', status: 'open' },
};

/** Stands in for the API you already have: on 127.0.0.1, on a free port, for requests with `apiKey` only. */
export async function startOrdersApi(apiKey: string) {
  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    const order = ORDERS[(request.url ?? '').replace('/orders/', '')];
    if (request.headers['x-api-key'] !== apiKey) answer(401, { error: 'invalid_key' });
    else if (!order) answer(404, { error: 'not_found' });
    else answer(200, { ...order, readBy: request.headers['x-user-id'] ?? 'nobody' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
