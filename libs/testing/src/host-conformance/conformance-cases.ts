/**
 * @file conformance-cases.ts
 * @description The exchanges a FrontMCP HTTP host must answer, each with the answer it must give
 */

import * as http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  CONFORMANCE_BODY_LIMIT,
  CONFORMANCE_CUSTOM_HEADER,
  CONFORMANCE_HOST,
  CONFORMANCE_MCP_PATH,
  CONFORMANCE_ORIGIN,
  sendTo,
  type ConformanceAnswer,
  type ConformanceRequest,
  type ConformanceServer,
} from './conformance-server';

/** The groups of cases, in the order they run. */
export const HOST_CONFORMANCE_GROUPS = [
  'routing',
  'query',
  'json-bodies',
  'form-bodies',
  'compressed-bodies',
  'host-and-origin',
  'cors',
  'security-headers',
  'conditional-requests',
  'errors',
  'mcp',
  'streaming',
  'fetch-routes',
  'request-listener',
  'lifecycle',
] as const;

export type HostConformanceGroup = (typeof HOST_CONFORMANCE_GROUPS)[number];

/** The groups a host may declare it does not support; every other group is required. */
export type HostCapability = Extract<
  HostConformanceGroup,
  'form-bodies' | 'compressed-bodies' | 'conditional-requests' | 'request-listener'
>;

export interface ConformanceCase {
  /** Stable id, `<group>.<name>`, used to list a deviation. */
  id: string;
  group: HostConformanceGroup;
  title: string;
  run(server: ConformanceServer): Promise<void>;
}

/** The answer a case requires. Only the headers named are checked; `null` requires the header to be absent. */
export interface ExpectedAnswer {
  status: number;
  headers?: Record<string, string | string[] | RegExp | null>;
  /** The body, parsed as JSON. */
  json?: unknown;
  /** Top-level fields of the body parsed as JSON; fields not named are not checked. */
  jsonFields?: Record<string, unknown>;
  /** The body, as text. */
  text?: string;
  /** The body names no file and line of a stack trace. */
  noStack?: boolean;
}

/** A case's answer was not the one required. */
export class HostConformanceError extends Error {
  constructor(problems: string[], request: ConformanceRequest, answer: ConformanceAnswer) {
    const sent = `${request.method ?? 'GET'} ${request.path} ${JSON.stringify(request.headers ?? {})}`;
    const received = JSON.stringify({ status: answer.status, headers: answer.headers, body: answer.body });
    super(`${problems.join('\n')}\nrequest: ${sent}\nanswer: ${received}`);
    this.name = 'HostConformanceError';
  }
}

const STACK_FRAME = /\bat .+:\d+:\d+/;

function headerProblem(name: string, actual: string | string[] | undefined, wanted: ExpectedAnswer['headers']) {
  const required = wanted?.[name];
  if (required === null) return actual === undefined ? undefined : `header ${name} must be absent, got ${actual}`;
  if (required instanceof RegExp) {
    return actual !== undefined && required.test(String(actual))
      ? undefined
      : `header ${name} must match ${required}, got ${actual}`;
  }
  // A header list comes from Node's own realm, which a test runner's sandbox may not share
  const received = Array.isArray(actual) ? Array.from(actual) : actual;
  return isDeepStrictEqual(received, required) ? undefined : `header ${name} must be ${required}, got ${actual}`;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Throws a {@link HostConformanceError} naming each way `answer` differs from `expected`. */
export function checkAnswer(request: ConformanceRequest, answer: ConformanceAnswer, expected: ExpectedAnswer): void {
  const problems: string[] = [];
  if (answer.status !== expected.status) problems.push(`status must be ${expected.status}, got ${answer.status}`);
  for (const name of Object.keys(expected.headers ?? {})) {
    const problem = headerProblem(name, answer.headers[name], expected.headers);
    if (problem) problems.push(problem);
  }
  const parsed = parsedJson(answer.body);
  if (expected.json !== undefined && !isDeepStrictEqual(parsed, expected.json)) {
    problems.push(`body must be ${JSON.stringify(expected.json)}`);
  }
  for (const [field, value] of Object.entries(expected.jsonFields ?? {})) {
    const received = (parsed as Record<string, unknown> | undefined)?.[field];
    if (!isDeepStrictEqual(received, value)) problems.push(`body.${field} must be ${JSON.stringify(value)}`);
  }
  if (expected.text !== undefined && answer.body !== expected.text) {
    problems.push(`body must be ${JSON.stringify(expected.text)}`);
  }
  if (expected.noStack && STACK_FRAME.test(answer.body)) problems.push('body must not carry a stack trace');
  if (problems.length > 0) throw new HostConformanceError(problems, request, answer);
}

/** A case of one request and its required answer. */
function exchange(
  id: string,
  group: HostConformanceGroup,
  title: string,
  request: ConformanceRequest,
  expected: ExpectedAnswer,
): ConformanceCase {
  return {
    id,
    group,
    title,
    run: async (server) => checkAnswer(request, await server.send(request), expected),
  };
}

const JSON_TYPE = /^application\/json/;
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  [CONFORMANCE_CUSTOM_HEADER.name]: CONFORMANCE_CUSTOM_HEADER.value,
};
const OVER_LIMIT = JSON.stringify({ padding: 'x'.repeat(CONFORMANCE_BODY_LIMIT * 2) });

const postJson = (path: string, body: string | Buffer | Array<string | Buffer>, contentType = 'application/json') => ({
  method: 'POST',
  path,
  headers: { 'content-type': contentType },
  body,
});

const MCP_ACCEPT = 'application/json, text/event-stream';

const mcpPost = (message: object, headers: Record<string, string> = {}): ConformanceRequest => ({
  method: 'POST',
  path: CONFORMANCE_MCP_PATH,
  headers: { 'content-type': 'application/json', accept: MCP_ACCEPT, ...headers },
  body: JSON.stringify(message),
});

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'host-conformance-client', version: '1.0.0' },
  },
};

const ECHO_CALL = {
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'conformance_echo', arguments: { text: 'hi' } },
};

/** The JSON-RPC message of an MCP answer, sent as JSON or as one SSE event. */
function rpcMessageOf(answer: ConformanceAnswer): Record<string, unknown> | undefined {
  const contentType = String(answer.headers['content-type'] ?? '');
  const text = contentType.startsWith('text/event-stream')
    ? answer.body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .join('')
    : answer.body;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Requires the answer to carry a JSON-RPC result whose fields named in `result` have these values. */
function checkRpcResult(request: ConformanceRequest, answer: ConformanceAnswer, result: Record<string, unknown>): void {
  checkAnswer(request, answer, { status: 200, headers: { 'content-type': /^(application\/json|text\/event-stream)/ } });
  const received = (rpcMessageOf(answer)?.['result'] ?? {}) as Record<string, unknown>;
  const picked = Object.fromEntries(Object.keys(result).map((key) => [key, received[key]]));
  if (!isDeepStrictEqual(picked, result)) {
    throw new HostConformanceError([`JSON-RPC result must have ${JSON.stringify(result)}`], request, answer);
  }
}

const ECHO_RESULT = { content: [{ type: 'text', text: JSON.stringify({ echoed: 'hi' }) }] };

/** Opens an MCP session and returns its id. */
async function openSession(server: ConformanceServer): Promise<string> {
  const request = mcpPost(INITIALIZE);
  const answer = await server.send(request);
  checkAnswer(request, answer, { status: 200, headers: { 'mcp-session-id': /\S/ } });
  const sessionId = String(answer.headers['mcp-session-id']);
  await server.send(mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sessionId }));
  return sessionId;
}

function refusedConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, (response) => {
      response.resume();
      resolve(false);
    });
    request.on('error', () => resolve(true));
    request.end();
  });
}

/** Every case, in the order they run; the last one stops the server. */
export const HOST_CONFORMANCE_CASES: readonly ConformanceCase[] = [
  exchange(
    'routing.param',
    'routing',
    'passes a :name segment to the route as params',
    { path: '/conformance/items/42' },
    { status: 200, headers: { 'content-type': JSON_TYPE }, json: { params: { id: '42' } } },
  ),
  exchange(
    'routing.two-params',
    'routing',
    'passes each :name segment',
    { path: '/conformance/items/7/parts/wheel' },
    { status: 200, json: { params: { id: '7', part: 'wheel' } } },
  ),
  exchange(
    'routing.decoded-param',
    'routing',
    'percent-decodes a param, an encoded slash included',
    { path: '/conformance/items/a%20b%2Fc' },
    { status: 200, json: { params: { id: 'a b/c' } } },
  ),
  exchange(
    'routing.object-member-param',
    'routing',
    'passes a param named like an object member as an own value',
    { path: '/conformance/items/__proto__' },
    { status: 200, json: { params: { id: '__proto__' } } },
  ),
  exchange(
    'routing.trailing-slash',
    'routing',
    'matches a path with one trailing slash',
    { path: '/conformance/items/42/' },
    { status: 200, json: { params: { id: '42' } } },
  ),
  exchange(
    'routing.case-insensitive',
    'routing',
    'matches a path whatever its case',
    { path: '/CONFORMANCE/Items/42' },
    { status: 200, json: { params: { id: '42' } } },
  ),
  exchange(
    'routing.head',
    'routing',
    'answers HEAD with the GET route and no body',
    { method: 'HEAD', path: '/conformance/items/42' },
    { status: 200, headers: { 'content-type': JSON_TYPE }, text: '' },
  ),
  exchange(
    'routing.other-method',
    'routing',
    'answers 404 to a method no route has',
    { method: 'DELETE', path: '/conformance/items/42' },
    { status: 404, noStack: true },
  ),
  exchange(
    'query.pairs',
    'query',
    'parses the query string into decoded values',
    { path: '/conformance/values?a=1&b=x%20y&c=a+b' },
    { status: 200, json: { params: {}, query: { a: '1', b: 'x y', c: 'a b' }, body: null, bodyBytes: null } },
  ),
  exchange(
    'query.repeated',
    'query',
    'gives a repeated key every value, in order',
    { path: '/conformance/values?tag=a&tag=b' },
    { status: 200, json: { params: {}, query: { tag: ['a', 'b'] }, body: null, bodyBytes: null } },
  ),
  exchange(
    'query.flat',
    'query',
    'keeps bracketed keys flat',
    { path: '/conformance/values?filter[a]=1&flag' },
    { status: 200, json: { params: {}, query: { 'filter[a]': '1', flag: '' }, body: null, bodyBytes: null } },
  ),
  exchange(
    'query.none',
    'query',
    'gives an empty query when there is none',
    { path: '/conformance/values' },
    { status: 200, json: { params: {}, query: {}, body: null, bodyBytes: null } },
  ),
  exchange(
    'json-bodies.object',
    'json-bodies',
    'parses a JSON body and keeps the bytes it was parsed from',
    postJson('/conformance/values', '{"a":[1,"b"]}'),
    { status: 200, json: { params: {}, query: {}, body: { a: [1, 'b'] }, bodyBytes: 13 } },
  ),
  exchange(
    'json-bodies.utf8',
    'json-bodies',
    'decodes UTF-8 JSON with a charset',
    postJson('/conformance/values', '{"name":"é"}', 'application/json; charset=utf-8'),
    { status: 200, json: { params: {}, query: {}, body: { name: 'é' }, bodyBytes: 13 } },
  ),
  exchange(
    'json-bodies.chunked',
    'json-bodies',
    'parses a chunked JSON body',
    postJson('/conformance/values', ['{"a":', '1}']),
    { status: 200, json: { params: {}, query: {}, body: { a: 1 }, bodyBytes: 7 } },
  ),
  exchange(
    'json-bodies.other-type',
    'json-bodies',
    'leaves a body of another media type unparsed',
    postJson('/conformance/values', 'hello', 'text/plain'),
    { status: 200, json: { params: {}, query: {}, body: null, bodyBytes: null } },
  ),
  exchange(
    'json-bodies.malformed',
    'json-bodies',
    'answers 400 to malformed JSON, without a stack',
    postJson('/conformance/values', '{"broken": '),
    { status: 400, noStack: true },
  ),
  exchange(
    'json-bodies.over-limit',
    'json-bodies',
    'answers 413 to a body over http.bodyLimit',
    postJson('/conformance/values', OVER_LIMIT),
    { status: 413, noStack: true },
  ),
  exchange(
    'json-bodies.chunked-over-limit',
    'json-bodies',
    'answers 413 to a chunked body that grows over http.bodyLimit',
    postJson('/conformance/values', [OVER_LIMIT.slice(0, 1000), OVER_LIMIT.slice(1000)]),
    { status: 413, noStack: true },
  ),
  exchange(
    'form-bodies.fields',
    'form-bodies',
    'parses a form body into decoded fields',
    postJson('/conformance/values', 'a=1&b=x%20y&c=a+b', 'application/x-www-form-urlencoded'),
    { status: 200, json: { params: {}, query: {}, body: { a: '1', b: 'x y', c: 'a b' }, bodyBytes: 17 } },
  ),
  exchange(
    'form-bodies.over-limit',
    'form-bodies',
    'answers 413 to a form body over http.bodyLimit',
    postJson('/conformance/values', `a=${'x'.repeat(CONFORMANCE_BODY_LIMIT * 2)}`, 'application/x-www-form-urlencoded'),
    { status: 413, noStack: true },
  ),
  exchange(
    'compressed-bodies.gzip',
    'compressed-bodies',
    'decodes a gzip JSON body',
    {
      ...postJson('/conformance/values', gzipSync('{"zipped":true}')),
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    },
    { status: 200, jsonFields: { body: { zipped: true } } },
  ),
  exchange(
    'compressed-bodies.decoded-over-limit',
    'compressed-bodies',
    'answers 413 when the decoded body is over http.bodyLimit',
    {
      ...postJson('/conformance/values', gzipSync(OVER_LIMIT)),
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    },
    { status: 413, noStack: true },
  ),
  exchange(
    'compressed-bodies.unknown-encoding',
    'compressed-bodies',
    'answers 415 to a content encoding it cannot decode',
    {
      ...postJson('/conformance/values', '{}'),
      headers: { 'content-type': 'application/json', 'content-encoding': 'bogus' },
    },
    { status: 415, noStack: true },
  ),
  exchange(
    'host-and-origin.host-refused',
    'host-and-origin',
    'answers 403 to a Host the server does not answer to',
    { path: '/conformance/items/42', headers: { host: 'evil.test' } },
    { status: 403, noStack: true },
  ),
  exchange(
    'host-and-origin.origin-refused',
    'host-and-origin',
    'answers 403 to an Origin the server does not allow',
    { path: '/conformance/items/42', headers: { origin: 'https://evil.test' } },
    { status: 403, noStack: true },
  ),
  exchange(
    'host-and-origin.mcp-origin-refused',
    'host-and-origin',
    'answers 403 to a refused Origin on the MCP endpoint',
    { ...mcpPost(INITIALIZE), headers: { ...mcpPost(INITIALIZE).headers, origin: 'https://evil.test' } },
    { status: 403, noStack: true },
  ),
  exchange(
    'host-and-origin.allowed',
    'host-and-origin',
    'serves an allowed Host and Origin',
    { path: '/conformance/items/42', headers: { host: CONFORMANCE_HOST, origin: CONFORMANCE_ORIGIN } },
    { status: 200, json: { params: { id: '42' } } },
  ),
  exchange(
    'cors.preflight',
    'cors',
    'answers a preflight from an allowed origin with 204 and the CORS headers',
    {
      method: 'OPTIONS',
      path: CONFORMANCE_MCP_PATH,
      headers: {
        origin: CONFORMANCE_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, mcp-session-id',
      },
    },
    {
      status: 204,
      headers: {
        'access-control-allow-origin': CONFORMANCE_ORIGIN,
        'access-control-allow-methods': /POST/,
        'access-control-allow-headers': /mcp-session-id/i,
      },
    },
  ),
  exchange(
    'cors.allowed-origin',
    'cors',
    'sends Allow-Origin, Expose-Headers with Mcp-Session-Id, and Vary: Origin to an allowed origin',
    { path: '/conformance/items/42', headers: { origin: CONFORMANCE_ORIGIN } },
    {
      status: 200,
      headers: {
        'access-control-allow-origin': CONFORMANCE_ORIGIN,
        'access-control-expose-headers': /Mcp-Session-Id/i,
        vary: /Origin/,
      },
    },
  ),
  exchange(
    'cors.no-origin',
    'cors',
    'sends no Access-Control-Allow-Origin without an Origin',
    { path: '/conformance/items/42' },
    { status: 200, headers: { 'access-control-allow-origin': null } },
  ),
  exchange(
    'security-headers.route',
    'security-headers',
    'sends the security headers, http.securityHeaders included, on a route',
    { path: '/conformance/items/42' },
    { status: 200, headers: SECURITY_HEADERS },
  ),
  exchange(
    'security-headers.mcp',
    'security-headers',
    'sends the security headers on the MCP endpoint',
    mcpPost(INITIALIZE),
    { status: 200, headers: SECURITY_HEADERS },
  ),
  {
    id: 'conditional-requests.if-none-match',
    group: 'conditional-requests',
    title: "answers 304 with no body to If-None-Match with the answer's ETag",
    run: async (server) => {
      const first = await server.send({ path: '/conformance/items/42' });
      const request = { path: '/conformance/items/42', headers: { 'if-none-match': String(first.headers.etag) } };
      checkAnswer(request, await server.send(request), { status: 304, text: '' });
    },
  },
  {
    id: 'conditional-requests.if-none-match-first',
    group: 'conditional-requests',
    title: 'answers 304 to a matching If-None-Match whatever If-Modified-Since says (RFC 9110)',
    run: async (server) => {
      const first = await server.send({ path: '/conformance/items/42' });
      const request = {
        path: '/conformance/items/42',
        headers: { 'if-none-match': String(first.headers.etag), 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
      };
      checkAnswer(request, await server.send(request), { status: 304, text: '' });
    },
  },
  exchange(
    'conditional-requests.other-etag',
    'conditional-requests',
    'answers 200 to an If-None-Match that does not match',
    { path: '/conformance/items/42', headers: { 'if-none-match': '"another"' } },
    { status: 200, headers: { etag: /\S/ }, json: { params: { id: '42' } } },
  ),
  exchange(
    'errors.not-found',
    'errors',
    'answers 404 to a path no route has, without a stack',
    { path: '/conformance/nowhere' },
    { status: 404, noStack: true },
  ),
  exchange(
    'errors.handler-throws',
    'errors',
    'answers 500 when a route throws, without a stack',
    { path: '/conformance/fail' },
    { status: 500, noStack: true },
  ),
  {
    id: 'mcp.initialize',
    group: 'mcp',
    title: 'opens a session with initialize over Streamable HTTP',
    run: async (server) => {
      const request = mcpPost(INITIALIZE);
      const answer = await server.send(request);
      checkAnswer(request, answer, { status: 200, headers: { 'mcp-session-id': /\S/ } });
      checkRpcResult(request, answer, { protocolVersion: '2025-06-18' });
    },
  },
  {
    id: 'mcp.tools-call',
    group: 'mcp',
    title: 'calls a tool in the session',
    run: async (server) => {
      const request = mcpPost(ECHO_CALL, { 'mcp-session-id': await openSession(server) });
      checkRpcResult(request, await server.send(request), ECHO_RESULT);
    },
  },
  {
    id: 'mcp.stateless-2026-07-28',
    group: 'mcp',
    title: 'answers a 2026-07-28 request with no session',
    run: async (server) => {
      const message = {
        ...ECHO_CALL,
        params: {
          ...ECHO_CALL.params,
          _meta: {
            [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
            [MCP_20260728_META.clientCapabilities]: {},
          },
        },
      };
      const request = mcpPost(message, {
        'mcp-protocol-version': PROTOCOL_2026_07_28,
        'mcp-method': 'tools/call',
        'mcp-name': 'conformance_echo',
      });
      const answer = await server.send(request);
      checkAnswer(request, answer, { status: 200, headers: { 'mcp-session-id': null } });
      checkRpcResult(request, answer, ECHO_RESULT);
    },
  },
  {
    id: 'streaming.mcp-sse',
    group: 'streaming',
    title: "keeps the MCP endpoint's SSE stream open",
    run: async (server) => {
      const sessionId = await openSession(server);
      const stream = await server.openStream({
        path: CONFORMANCE_MCP_PATH,
        headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
      });
      const endedEarly = await stream.endsWithin(300);
      const answer = { status: stream.status, headers: stream.headers, body: endedEarly ? '<ended>' : '<open>' };
      checkAnswer({ path: CONFORMANCE_MCP_PATH }, answer, {
        status: 200,
        headers: { 'content-type': /^text\/event-stream/ },
        text: '<open>',
      });
    },
  },
  {
    id: 'streaming.fetch-route',
    group: 'streaming',
    title: 'writes each chunk of a streamed Response as it comes',
    run: async (server) => {
      const firstChunks: string[] = [];
      const request: ConformanceRequest = {
        path: '/conformance/web/events',
        onFirstChunk: (chunk) => {
          firstChunks.push(chunk);
          server.firstChunkRead();
        },
      };
      const answer = await server.send(request);
      checkAnswer(request, answer, {
        status: 200,
        headers: { 'content-type': /^text\/event-stream/ },
        text: 'data: first\n\ndata: second\n\n',
      });
      checkAnswer(request, { ...answer, body: firstChunks.join('|') }, { status: 200, text: 'data: first\n\n' });
    },
  },
  exchange(
    'fetch-routes.params-and-url',
    'fetch-routes',
    'gives a fetch route its params and the absolute URL',
    { path: '/conformance/web/files/42?v=1' },
    {
      status: 200,
      headers: { 'content-type': JSON_TYPE, ...SECURITY_HEADERS },
      json: { id: '42', url: `http://${CONFORMANCE_HOST}/conformance/web/files/42?v=1` },
    },
  ),
  exchange(
    'fetch-routes.body',
    'fetch-routes',
    'gives a fetch route the request body',
    postJson('/conformance/web/echo', 'bytes as sent', 'text/plain'),
    { status: 200, headers: { 'content-type': /^text\/plain/ }, text: 'bytes as sent' },
  ),
  exchange(
    'fetch-routes.chunked-body',
    'fetch-routes',
    'gives a fetch route a chunked request body',
    postJson('/conformance/web/echo', ['one ', 'two'], 'text/plain'),
    { status: 200, text: 'one two' },
  ),
  exchange(
    'fetch-routes.over-limit',
    'fetch-routes',
    'answers 413 to a fetch route body over http.bodyLimit',
    postJson('/conformance/web/echo', 'x'.repeat(CONFORMANCE_BODY_LIMIT * 2), 'text/plain'),
    { status: 413, noStack: true },
  ),
  exchange(
    'fetch-routes.set-cookie',
    'fetch-routes',
    'sends each Set-Cookie of the Response',
    { path: '/conformance/web/cookies' },
    { status: 204, headers: { 'set-cookie': ['first=1', 'second=2'] } },
  ),
  {
    id: 'request-listener.serves',
    group: 'request-listener',
    title: 'getRequestListener() serves the routes and the MCP endpoint',
    run: async (server) => {
      const listener = server.host?.getRequestListener();
      if (typeof listener !== 'function') throw new Error('getRequestListener() returned no listener');
      const listening = http.createServer(listener);
      await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
      try {
        const port = (listening.address() as { port: number }).port;
        const routeRequest = { path: '/conformance/items/42' };
        checkAnswer(routeRequest, await sendTo(port, routeRequest), {
          status: 200,
          headers: SECURITY_HEADERS,
          json: { params: { id: '42' } },
        });
        const initialize = mcpPost(INITIALIZE);
        checkRpcResult(initialize, await sendTo(port, initialize), { protocolVersion: '2025-06-18' });
      } finally {
        await new Promise((resolve) => listening.close(resolve));
      }
    },
  },
  {
    id: 'lifecycle.stop',
    group: 'lifecycle',
    title: 'stop() closes the port',
    run: async (server) => {
      await server.stop();
      if (!(await refusedConnection(server.port))) throw new Error(`port ${server.port} still answers after stop()`);
    },
  },
];
