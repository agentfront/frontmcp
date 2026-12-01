// Generated requests, valid and malformed, sent to the Express host and the node:http host, answer by answer (#1584).
// Shared by the comparison specs of Express 4 and Express 5. FRONTMCP_HOST_COMPARISON_CASES sets how many requests a
// run sends (300 by default), FRONTMCP_HOST_COMPARISON_SEED the seed (1584 by default).
import type * as http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import * as zlib from 'node:zlib';

import type { ServerRequestHandler } from '../../../common';
import { sdkHttpHandler } from '../../sdk-http-handler';
import { isJson, isUrlencoded } from '../host-adapter.shared';
import {
  describeRequest,
  normalized,
  send,
  type Answer,
  type Exchange,
  type HostPair,
  type Register,
} from './node-http.host.parity';

export const COMPARISON_CASES = Number(process.env['FRONTMCP_HOST_COMPARISON_CASES'] || 300);
export const COMPARISON_SEED = Number(process.env['FRONTMCP_HOST_COMPARISON_SEED'] || 1584);

/** The body limit of the compared hosts, small enough for generated bodies to pass it. */
export const COMPARISON_OPTIONS = { bodyLimit: '2kb' };

/** FrontMCP-style handlers that each answer with their name and the request they saw. */
export const comparisonRoutes: Register = (host) => {
  const answer = (route: string): ServerRequestHandler =>
    sdkHttpHandler((req, res) => {
      res.status(200).json({ route, ...describeRequest(req) });
    });
  host.registerMiddleware(
    '',
    sdkHttpHandler((req, res, next) => {
      if (req.path === '/echo') return res.json({ route: 'echo middleware', ...describeRequest(req) });
      next();
    }),
  );
  host.registerMiddleware(
    '/oauth/provider/:providerId/callback',
    sdkHttpHandler((req, res, next) => {
      if (req.method === 'POST') return res.json({ route: 'callback middleware', ...describeRequest(req) });
      next();
    }),
  );
  host.registerRoute('GET', '/', answer('GET /'));
  host.registerRoute('GET', '/healthz', answer('GET /healthz'));
  host.registerRoute('GET', '/mcp', answer('GET /mcp'));
  host.registerRoute('POST', '/mcp', answer('POST /mcp'));
  host.registerRoute('DELETE', '/mcp', answer('DELETE /mcp'));
  host.registerRoute('GET', '/items/:id', answer('GET /items/:id'));
  host.registerRoute('POST', '/items/:id', answer('POST /items/:id'));
  host.registerRoute('GET', '/items/:id/parts/:part', answer('GET /items/:id/parts/:part'));
  host.registerRoute('GET', '/.well-known/oauth-protected-resource', answer('GET /.well-known/...'));
  host.registerRoute('GET', '/v1.0/status', answer('GET /v1.0/status'));
  host.registerRoute('PUT', '/a-b/c_d', answer('PUT /a-b/c_d'));
};

const SEGMENTS = [
  ...['mcp', 'MCP', 'healthz', 'items', 'parts', 'echo', 'oauth', 'provider', 'callback', 'a-b', 'c_d', 'v1.0'],
  ...['.well-known', 'oauth-protected-resource', 'status', '7', 'abc', '', '.', '..', 'v1x0', 'a.b', '~user'],
  ...['%2F', '%2f', 'a%2Fb', '%2e%2e', '%2E', '%00', 'x%00', '%20', '%E0%A4%A', '%zz', '%', '%C3%A9', '%EF%BC%8F'],
  ...['%EF%BD%8Dcp', ';x=1', '*', '@', ':id', '%3A', '\\', '|', '{}', "'", '"', '%25', '%252F', 'é'],
];
const ROUTE_PATHS = [
  ...['/', '/healthz', '/mcp', '/mcp', '/items/:id', '/items/:id/parts/:part', '/.well-known/oauth-protected-resource'],
  ...['/v1.0/status', '/a-b/c_d', '/echo', '/oauth/provider/:id/callback', '/oauth/provider/:id/callback/next'],
];
const PARAM_VALUES = [
  ...['7', 'abc', 'a%2Fb', 'a%2fb', '%2e%2e', '%2E', '%00', 'x%00y', '%E0%A4%A', '%zz', '%C3%A9', '%EF%BC%8F', '..'],
  ...['.', 'a.b', '~u', '%25', '%252F', ':id', '__proto__', 'constructor', 'hasOwnProperty', '%20', '+', '%2B'],
];
/** Changes to a route's path that one of the hosts might read differently from the other. */
const PATH_CHANGES: Array<(path: string) => string> = [
  (path) => path.toUpperCase(),
  (path) => `${path}/`,
  (path) => `${path}//`,
  (path) => `/${path}`,
  (path) => path.replace(/\//g, '//'),
  (path) => path.replace(/\/(?=.)/g, '%2F'),
  (path) => path.replace(/\/(?=.)/g, '%2f'),
  (path) => path.replace(/\/(?=.)/g, '%EF%BC%8F'),
  (path) => `${path}%00`,
  (path) => `/x/..${path}`,
  (path) => `/%2e%2e${path}`,
  (path) => path.replace('/', '/./'),
  (path) => `${path}/extra`,
  (path) => `${path}.`,
  (path) => `${path};a=b`,
  (path) => path.replace(/[a-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`),
  (path) =>
    path.replace(/[a-z]/, (letter) => encodeURIComponent(String.fromCharCode(letter.charCodeAt(0) - 0x61 + 0xff41))),
];
const QUERY_KEYS = ['a', 'a[b]', 'a[]', 'a[0]', '__proto__', 'constructor', 'toString', 'a.b', '%5B', 'x%00', '', 'id'];
const QUERY_VALUES = ['1', '', 'x%20y', '+', '%', '%zz', 'a=b', '[]', '%E2%82%AC', 'a+b'];
const METHODS = ['GET', 'GET', 'GET', 'POST', 'POST', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'PATCH'];
const CONTENT_TYPES = [
  ...['application/json', 'application/json', 'application/json; charset=utf-8', 'application/json; charset=UTF-8'],
  ...['application/json;charset="utf-8"', 'application/json; charset=latin1', 'application/json; charset=utf-16le'],
  ...['APPLICATION/JSON', 'application/x-www-form-urlencoded', 'application/x-www-form-urlencoded; charset=utf-8'],
  ...['application/vnd.api+json', 'application/merge-patch+json', 'text/plain', 'application/*', 'invalid', ''],
  'application/json, application/x-www-form-urlencoded',
];
const BODIES = [
  ...['{}', '[]', '{"a":1}', '{"jsonrpc":"2.0","id":1,"method":"ping"}', '[1,"b",null]', '"text"', '1', 'null'],
  ...['true', '', '  ', '{', '{"a":', '{"a":1}tail', '{"__proto__":{"x":1}}', '{"constructor":{"a":1}}'],
  ...['﻿{"bom":true}', 'a=1&b[c]=2&a=3', 'a[]=1&a[]=2', 'x=%zz&y=%E2%82%AC', 'constructor=1&toString=2', '=1'],
];
const ENCODINGS = ['gzip', 'deflate', 'br', 'identity', 'GZIP', 'bogus', 'gzip, deflate'];
const ENCODERS: Record<string, (input: Buffer) => Buffer> = {
  gzip: (input) => zlib.gzipSync(input),
  deflate: (input) => zlib.deflateSync(input),
  br: (input) => zlib.brotliCompressSync(input),
};

/** mulberry32: a small seeded generator, so the same seed sends the same requests. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

class ExchangeGenerator {
  private readonly random: () => number;

  constructor(seed: number) {
    this.random = seededRandom(seed);
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)];
  }

  private chance(probability: number): boolean {
    return this.random() < probability;
  }

  private path(): string {
    if (this.chance(0.03)) return this.pick(['http://127.0.0.1/mcp', 'http://[/', 'mcp', '*']);
    if (this.chance(0.7)) {
      const path = this.pick(ROUTE_PATHS).replace(/:\w+/g, () => this.pick(PARAM_VALUES));
      return this.chance(0.5) ? this.pick(PATH_CHANGES)(path) : path;
    }
    const segmentCount = Math.floor(this.random() * 4);
    const segments = Array.from({ length: segmentCount }, () => this.pick(SEGMENTS));
    let path = `/${segments.join('/')}`;
    if (this.chance(0.15)) path += '/';
    if (this.chance(0.05)) path = `/${path}`;
    return path;
  }

  private query(): string {
    if (this.chance(0.5)) return '';
    if (this.chance(0.1)) return '?';
    const pairCount = 1 + Math.floor(this.random() * 3);
    const pairs = Array.from({ length: pairCount }, () =>
      this.chance(0.15) ? this.pick(QUERY_KEYS) : `${this.pick(QUERY_KEYS)}=${this.pick(QUERY_VALUES)}`,
    );
    return `?${pairs.join(this.chance(0.9) ? '&' : ';')}`;
  }

  private body(): Pick<Exchange, 'headers' | 'body'> {
    const headers: Record<string, string> = {};
    const contentType = this.pick(CONTENT_TYPES);
    if (contentType) headers['content-type'] = contentType;
    let body: Buffer = Buffer.from(this.chance(0.1) ? `{"padding":"${'x'.repeat(3000)}"}` : this.pick(BODIES));
    if (this.chance(0.03)) body = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    if (this.chance(0.25)) {
      const encoding = this.pick(ENCODINGS);
      headers['content-encoding'] = encoding;
      const encode = ENCODERS[encoding.toLowerCase()];
      if (encode && this.chance(0.8)) body = encode(body);
    }
    return { headers, body };
  }

  exchange(): Exchange {
    const method = this.pick(METHODS);
    const exchange: Exchange = { method, path: `${this.path()}${this.query()}` };
    const sendsBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? this.chance(0.85) : this.chance(0.1);
    if (sendsBody) Object.assign(exchange, this.body());
    if (this.chance(0.1)) exchange.headers = { ...exchange.headers, accept: this.pick(['text/html', '*/*', 'x/y']) };
    return exchange;
  }
}

/** The generated requests of a run. */
export function generatedExchanges(seed = COMPARISON_SEED, count = COMPARISON_CASES): Exchange[] {
  const generator = new ExchangeGenerator(seed);
  return Array.from({ length: count }, () => generator.exchange());
}

/** Which route answered, its status, and the params, query and body it parsed. */
export interface Outcome {
  status: number;
  route?: string;
  params?: unknown;
  query?: unknown;
  body?: unknown;
}

export function outcomeOf(answer: Answer): Outcome {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(answer.body) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  if (typeof parsed?.['route'] !== 'string') return { status: answer.status };
  const { route, params, query, body } = parsed;
  return { status: answer.status, route: route as string, params, query, body };
}

/** The content type headers of an exchange, as the hosts' body parsers read them. */
const requestOf = (exchange: Exchange) =>
  ({
    headers: { ...exchange.headers, 'content-length': String(exchange.body?.length ?? 0) },
  }) as unknown as http.IncomingMessage;

const charsetOf = (exchange: Exchange) =>
  /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(exchange.headers?.['content-type'] ?? '')?.[1].toLowerCase() ?? 'utf-8';

const DECODERS: Record<string, (input: Buffer) => Buffer> = {
  gzip: (input) => zlib.gunzipSync(input),
  deflate: (input) => zlib.inflateSync(input),
  br: (input) => zlib.brotliDecompressSync(input),
  identity: (input) => input,
};

/** The flat fields of an exchange's form body, as the native host parses them: a repeated field as an array. */
export function flatFormFields(exchange: Exchange): Record<string, string | string[]> {
  const encoding = (exchange.headers?.['content-encoding'] ?? 'identity').toLowerCase();
  const bytes = DECODERS[encoding](Buffer.from(exchange.body ?? ''));
  const fields: Record<string, string | string[]> = Object.create(null);
  for (const [name, value] of new URLSearchParams(bytes.toString('utf8'))) {
    const seen = fields[name];
    fields[name] = seen === undefined ? value : Array.isArray(seen) ? [...seen, value] : [seen, value];
  }
  // Through JSON, as the answers are, so a field such as `__proto__` is an own key
  return JSON.parse(JSON.stringify(fields)) as Record<string, string | string[]>;
}

/**
 * What the native host (`future.builtInHost`, 2.0) does differently from the Express 5 host, on purpose. Each entry
 * names the requests it covers and the answer it allows for them besides Express's own.
 */
export const NATIVE_HOST_DIFFERENCES: Array<{
  difference: string;
  covers: (exchange: Exchange) => boolean;
  check: (native: Outcome, express: Outcome, exchange: Exchange) => boolean;
}> = [
  {
    difference: 'JSON in a charset other than UTF-8 gets 415 (Express decodes it with iconv-lite)',
    covers: (exchange) => exchange.body !== undefined && isJson(requestOf(exchange)) && charsetOf(exchange) !== 'utf-8',
    check: (native, express) => native.status === 415 || isDeepStrictEqual(native, express),
  },
  {
    difference: 'a form body is parsed as flat fields: a[b]=1 stays the key "a[b]" (Express parses it with qs)',
    covers: (exchange) => exchange.body !== undefined && isUrlencoded(requestOf(exchange)),
    check: (native, express, exchange) =>
      isDeepStrictEqual({ ...native, body: undefined }, { ...express, body: undefined }) &&
      (native.route === undefined || isDeepStrictEqual(native.body, flatFormFields(exchange))),
  },
];

export interface Difference {
  exchange: Exchange;
  express: unknown;
  nodeHttp: unknown;
}

/** Sends each exchange to both hosts of `pair` and returns those whose `view` of the answers differs. */
export async function differencesBetween(
  pair: HostPair,
  exchanges: Exchange[],
  compare: (exchange: Exchange, viaNodeHttp: Answer, viaExpress: Answer) => Difference | undefined,
): Promise<Difference[]> {
  const differences: Difference[] = [];
  for (const exchange of exchanges) {
    const viaExpress = normalized(await send(pair.express, exchange), pair.express);
    const viaNodeHttp = normalized(await send(pair.native, exchange), pair.native);
    const difference = compare(exchange, viaNodeHttp, viaExpress);
    if (difference) differences.push(difference);
  }
  return differences;
}

/** The whole answer: status, headers and body, as the 1.x host must give Express's own. */
export function wholeAnswerDifference(exchange: Exchange, viaNodeHttp: Answer, viaExpress: Answer) {
  if (isDeepStrictEqual(viaNodeHttp, viaExpress)) return undefined;
  return { exchange, express: viaExpress, nodeHttp: viaNodeHttp };
}

/** The outcome, with the native host's listed differences allowed. */
export function nativeOutcomeDifference(exchange: Exchange, viaNodeHttp: Answer, viaExpress: Answer) {
  const native = outcomeOf(viaNodeHttp);
  const express = outcomeOf(viaExpress);
  const listed = NATIVE_HOST_DIFFERENCES.find((entry) => entry.covers(exchange));
  const same = listed ? listed.check(native, express, exchange) : isDeepStrictEqual(native, express);
  return same ? undefined : { exchange, express, nodeHttp: native };
}

/** A difference as a failure message line: the request to send again, and both answers. */
export function describeDifference({ exchange, express, nodeHttp }: Difference): string {
  const request = {
    ...exchange,
    body: exchange.body === undefined ? undefined : Buffer.from(exchange.body).toString('base64'),
  };
  return JSON.stringify({ request, express, nodeHttp });
}
