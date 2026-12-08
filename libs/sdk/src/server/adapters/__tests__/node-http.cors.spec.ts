// The built-in host's CORS answers as the `cors` package answers on the Express host (#1582); a preflight is passed on
// to the `http:request` flow (#1842).
import * as http from 'node:http';

import cors from 'cors';

import type { CorsOptions } from '../../../common';
import { corsPreflightOptions } from '../../middleware/cors-preflight';
import { corsMiddleware } from '../node-http/cors';
import type { RequestHandler } from '../node-http/router';

interface CorsAnswer {
  status: number;
  headers: Record<string, string | undefined>;
  reachedRoute: boolean;
}

const CORS_HEADERS = [
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-max-age',
  'vary',
];

let marked: CorsOptions | undefined;

async function answerOf(middleware: RequestHandler, method: string, headers: Record<string, string>) {
  let reachedRoute = false;
  marked = undefined;
  const server = http.createServer((req, res) => {
    Object.defineProperty(req, 'path', { value: new URL(req.url ?? '/', 'http://host').pathname });
    middleware(req as never, res as never, (error) => {
      reachedRoute = !error;
      marked = corsPreflightOptions(req);
      res.statusCode = error ? 500 : 200;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method, headers });
    const answer: CorsAnswer = { status: response.status, headers: {}, reachedRoute };
    for (const name of CORS_HEADERS) answer.headers[name] = response.headers.get(name) ?? undefined;
    return answer;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const viaCorsPackage = (options: CorsOptions) =>
  cors({ ...options, credentials: options.credentials ?? false, maxAge: options.maxAge ?? 300 }) as never;

const OPTION_CASES: Array<[string, CorsOptions]> = [
  ['origin true', { origin: true }],
  ['a single origin', { origin: 'https://app.example' }],
  ['any origin', { origin: '*' }],
  ['an origin list', { origin: ['https://app.example', 'https://other.example'] }],
  ['credentials and a max age', { origin: true, credentials: true, maxAge: 60 }],
  ['an origin function', { origin: (origin, done) => done(null, origin === 'https://app.example') }],
];

const REQUEST_CASES: Array<[string, string, Record<string, string>]> = [
  ['a listed origin', 'GET', { origin: 'https://app.example' }],
  ['an unlisted origin', 'GET', { origin: 'https://evil.example' }],
  ['no origin', 'POST', {}],
];

describe('CORS on the built-in host', () => {
  describe.each(OPTION_CASES)('with %s', (_name, options) => {
    it.each(REQUEST_CASES)('answers %s as the cors package does', async (_request, method, headers) => {
      const native = await answerOf(corsMiddleware(options, new Set()), method, headers);
      const viaPackage = await answerOf(viaCorsPackage(options), method, headers);

      expect(native).toEqual(viaPackage);
    });
  });

  it('passes a preflight on to the flow, marked with its options and without CORS headers', async () => {
    const options: CorsOptions = { origin: ['https://app.example'] };
    const answer = await answerOf(corsMiddleware(options, new Set()), 'OPTIONS', {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
    });

    expect(answer.reachedRoute).toBe(true);
    expect(answer.headers['access-control-allow-origin']).toBeUndefined();
    expect(marked).toBe(options);
  });

  it('leaves the public paths alone', async () => {
    const answer = await answerOf(corsMiddleware({ origin: true }, new Set(['/mcp'])), 'OPTIONS', {
      origin: 'https://app.example',
    });

    expect(answer).toEqual({ status: 200, headers: expect.any(Object), reachedRoute: true });
    expect(answer.headers['access-control-allow-origin']).toBeUndefined();
    expect(marked).toBeUndefined();
  });

  it('passes an origin function error on', async () => {
    const failing = corsMiddleware({ origin: (_origin, done) => done(new Error('lookup failed')) }, new Set());

    expect(await answerOf(failing, 'GET', { origin: 'https://app.example' })).toMatchObject({
      status: 500,
      reachedRoute: false,
    });
  });
});
