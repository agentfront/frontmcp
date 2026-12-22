import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';

/** What the proxy does with a request before it forwards it; `true` when it answered the request itself. */
export type CallbackInterceptor = (
  request: IncomingMessage,
  body: string,
  response: ServerResponse,
) => Promise<boolean>;

export interface CallbackProxy {
  /** The callback URL to subscribe with. */
  url: string;
  close(): Promise<void>;
}

/** The body of a request, read whole. */
export async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** A callback in front of `receiverUrl`: each request goes through `intercept`, then to `receiverUrl` itself. */
export async function startCallbackProxy(receiverUrl: string, intercept: CallbackInterceptor): Promise<CallbackProxy> {
  const proxy: Server = createServer(async (request, response) => {
    const body = await bodyOf(request);
    if (await intercept(request, body, response)) return;
    const headers = Object.fromEntries(
      Object.entries(request.headers).filter(([name]) => !['host', 'connection', 'content-length'].includes(name)),
    ) as Record<string, string>;
    const answer = await fetch(receiverUrl, {
      method: request.method,
      headers,
      body: body || undefined,
    });
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/hooks/mcp`,
    close: () => new Promise((resolve) => proxy.close(() => resolve())),
  };
}
