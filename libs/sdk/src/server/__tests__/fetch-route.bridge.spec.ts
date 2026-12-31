import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { NodeHttpHostAdapter } from '../adapters/node-http.host.adapter';
import { fetchRouteHandler } from '../fetch-route.bridge';

const BODY_LIMIT = 64 * 1024;

describe('the request a web-standard route receives', () => {
  let host: NodeHttpHostAdapter;
  let port: number;
  const paths: string[] = [];
  let pieces: number[] = [];

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    host = new NodeHttpHostAdapter();
    const file = async (request: Request) => {
      paths.push(new URL(request.url).pathname);
      return new Response('served');
    };
    const upload = async (request: Request) => {
      pieces = [];
      const decoder = new TextDecoder();
      let text = '';
      for await (const piece of request.body as unknown as AsyncIterable<Uint8Array>) {
        pieces.push(piece.byteLength);
        text += decoder.decode(piece, { stream: true });
      }
      return new Response(text);
    };
    host.registerRoute('GET', '/files/:folder/:name', fetchRouteHandler(file, BODY_LIMIT));
    host.registerRoute('POST', '/upload', fetchRouteHandler(upload, BODY_LIMIT));
    await host.start(0, '127.0.0.1');
    port = ((host as unknown as { listener: { server: http.Server } }).listener.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await host.stop(0);
    jest.restoreAllMocks();
  });

  beforeEach(() => void paths.splice(0));

  const statusOf = (path: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path, agent: false }, (response) => resolve(response.resume().statusCode))
        .on('error', reject);
    });

  it.each(['/files/public/%2e%2e', '/files/%2e%2e/private', '/files/public/a\\..\\b', '/files/./name'])(
    'answers 400 to %s, whose URL has another path',
    async (path) => {
      expect(await statusOf(path)).toBe(400);
      expect(paths).toEqual([]);
    },
  );

  it.each([
    ['/files/public/a%20b', '/files/public/a%20b'],
    ['/files/public/a"b', '/files/public/a%22b'],
    ['/files/public/a%2Fb?x=../y', '/files/public/a%2Fb'],
  ])('serves %s', async (path, received) => {
    expect(await statusOf(path)).toBe(200);
    expect(paths).toEqual([received]);
  });

  it('hands on small pieces of a body joined, and a single one without waiting for the end', async () => {
    const text = 'abcdefghij'.repeat(30);
    const outgoing = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/upload', agent: false });
    outgoing.setNoDelay(true);
    const answer = new Promise<string>((resolve, reject) => {
      outgoing.on('error', reject);
      outgoing.on('response', (response) => {
        let body = '';
        response.setEncoding('utf8').on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve(body));
      });
    });
    outgoing.write('first');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const beforeTheRest = [...pieces];
    for (const character of text) {
      outgoing.write(character);
      await new Promise((resolve) => setImmediate(resolve));
    }
    outgoing.end();

    expect(await answer).toBe(`first${text}`);
    expect(beforeTheRest).toEqual([5]);
    expect(pieces.length).toBeLessThan(20);
  });
});
