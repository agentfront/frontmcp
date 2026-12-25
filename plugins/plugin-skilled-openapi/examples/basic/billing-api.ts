import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Stands in for the API you already have: on 127.0.0.1, on a free port, for requests with `token` only. */
export async function startBillingApi(token: string) {
  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    if (request.headers.authorization !== `Bearer ${token}`) answer(401, { error: 'invalid_token' });
    else if (request.url === '/plans') answer(200, { plans: ['free', 'pro'] });
    else if (request.url === '/invoices/INV-1') answer(200, { id: 'INV-1', status: 'paid' });
    else answer(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
