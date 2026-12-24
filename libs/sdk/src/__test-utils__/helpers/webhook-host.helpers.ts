/// <reference types="jest" />
/** The hosts of webhook subscribers: one local HTTP server, with a callback URL for each subscriber. */
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { waitFor } from './async.helpers';

/** The body one callback was sent. */
export interface ReceivedWebhook {
  /** Whose callback it is, by the name `urlOf()` was given. */
  subscriber: string;
  body: Record<string, unknown> & { data?: Record<string, unknown> };
}

export interface WebhookHost {
  /** What was delivered so far, in the order it arrived. */
  received: ReceivedWebhook[];
  urlOf(subscriber: string): string;
  /** Wait for `count` deliveries. */
  holds(count: number): Promise<void>;
  close(): Promise<void>;
}

export async function startWebhookHost(): Promise<WebhookHost> {
  const received: ReceivedWebhook[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        subscriber: String(request.url).slice(1),
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    received,
    urlOf: (subscriber) => `${origin}/${subscriber}`,
    holds: (count) => waitFor(() => received.length >= count, { interval: 5 }),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
