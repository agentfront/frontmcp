// The answer the `http:request` flow gives a CORS preflight (#1842): for an allowed origin, what the `cors` package
// answers; for a refused one, no Access-Control headers at all.
import * as http from 'node:http';

import cors from 'cors';

import type { CorsOptions } from '../../../common';
import { corsPreflightAnswer, corsPreflightOptions, markCorsPreflight } from '../cors-preflight';

const PREFLIGHT = {
  origin: 'https://app.example',
  'access-control-request-method': 'POST',
  'access-control-request-headers': 'content-type, mcp-session-id',
};

/** The headers the `cors` package answers a preflight with, lower-cased as `corsPreflightAnswer` is compared. */
async function packageAnswer(options: CorsOptions, headers: Record<string, string>): Promise<Record<string, string>> {
  const middleware = cors({ ...options, credentials: options.credentials ?? false, maxAge: options.maxAge ?? 300 });
  const server = http.createServer((req, res) => middleware(req, res, () => res.end()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'OPTIONS', headers });
    const answer: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (name.startsWith('access-control-') || name === 'vary' || name === 'content-length') answer[name] = value;
    });
    return answer;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function answerOf(options: CorsOptions, headers: Record<string, string>): Promise<Record<string, string>> {
  const { headers: answered } = await corsPreflightAnswer(options, { headers });
  return Object.fromEntries(Object.entries(answered).map(([name, value]) => [name.toLowerCase(), value]));
}

describe('corsPreflightAnswer', () => {
  it.each<[string, CorsOptions]>([
    ['a listed origin', { origin: ['https://app.example', 'https://other.example'] }],
    ['a single origin', { origin: 'https://app.example' }],
    ['the wildcard', { origin: '*' }],
    ['every origin reflected', { origin: true }],
    ['credentials and a max age', { origin: true, credentials: true, maxAge: 60 }],
    ['an origin function that allows it', { origin: (origin, done) => done(null, origin === 'https://app.example') }],
  ])('answers %s as the cors package does', async (_name, options) => {
    expect(await answerOf(options, PREFLIGHT)).toEqual(await packageAnswer(options, PREFLIGHT));
  });

  it('answers the wildcard with * and no Vary on Origin', async () => {
    expect(await answerOf({ origin: '*' }, PREFLIGHT)).toEqual(
      expect.objectContaining({ 'access-control-allow-origin': '*', vary: 'Access-Control-Request-Headers' }),
    );
  });

  it.each<[string, CorsOptions]>([
    ['an unlisted origin', { origin: ['https://other.example'] }],
    ['an origin function that refuses it', { origin: (_origin, done) => done(null, false) }],
    ['CORS left off', { origin: false }],
  ])('refuses %s with no Access-Control headers', async (_name, options) => {
    expect(await answerOf(options, PREFLIGHT)).toEqual({ 'content-length': '0', vary: 'Origin' });
  });

  it('refuses a request without an Origin when origins are listed', async () => {
    expect(await answerOf({ origin: ['https://app.example'] }, {})).toEqual({ 'content-length': '0', vary: 'Origin' });
  });

  it('rejects with the error of an origin function', async () => {
    const failing: CorsOptions = { origin: (_origin, done) => done(new Error('lookup failed')) };

    await expect(corsPreflightAnswer(failing, { headers: PREFLIGHT })).rejects.toThrow('lookup failed');
  });
});

describe('markCorsPreflight', () => {
  it('keeps the options a host marked a request with', () => {
    const request = {};
    const options: CorsOptions = { origin: true };

    expect(corsPreflightOptions(request)).toBeUndefined();
    markCorsPreflight(request, options);
    expect(corsPreflightOptions(request)).toBe(options);
  });
});
