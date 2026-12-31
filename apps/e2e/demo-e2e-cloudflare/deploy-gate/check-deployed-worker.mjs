#!/usr/bin/env node
// Checks a deployed FrontMCP Worker the way the other targets are checked, for the Cloudflare deploy gate (#1621).
//
//   node check-deployed-worker.mjs --url https://<worker>.workers.dev --phase without-secret [--sessions]
//   node check-deployed-worker.mjs --url https://<worker>.workers.dev --phase with-secret [--sessions]
//
// `without-secret` runs while the Worker has NODE_ENV=production and no MCP_SESSION_SECRET: MCP 2026-07-28 is served, and
// so are older clients, unless the Worker keeps --sessions, whose ids need it: then their initialize answers 500
// SESSION_SECRET_REQUIRED. `with-secret` runs once the secret is set:
// initialize, tools/list and tools/call on 2025-11-25 and 2025-06-18, and with --sessions a session that keeps its id
// and a standalone GET stream. A failed check prints its request, the response status and body, and exits 1.
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    path: { type: 'string', default: '/mcp' },
    phase: { type: 'string' },
    sessions: { type: 'boolean', default: false },
  },
});

if (!values.url || !['without-secret', 'with-secret'].includes(values.phase ?? '')) {
  console.error('usage: check-deployed-worker.mjs --url <worker url> --phase without-secret|with-secret [--sessions]');
  process.exit(2);
}

const MCP_URL = new URL(values.path, values.url).toString();
const LATEST = '2026-07-28';
const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
};
const CLIENT_INFO = { name: 'frontmcp-deploy-gate', version: '1.0.0' };
const failures = [];

class CheckFailure extends Error {
  constructor(message, exchange) {
    super(message);
    this.exchange = exchange;
  }
}

// Cloudflare's own answers from a server that does not know the new Worker yet; the request never reached the Worker.
function isWorkerUnknown({ status, text, json }) {
  return (status === 404 && json?.error_code === 1042) || (status === 500 && text.includes('Script not found'));
}

// One such server is enough to fail a check, also after others answered, so ask again for up to a minute.
async function send(method, url, options) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const exchange = await sendOnce(method, url, options);
    if (!isWorkerUnknown(exchange) || Date.now() > deadline) return exchange;
    console.log(`     ${method} ${url}: Cloudflare does not know the Worker yet, asking again`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function sendOnce(method, url, { headers = {}, body } = {}) {
  const request = { method, url, headers, body };
  const response = await fetch(url, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const contentType = response.headers.get('content-type') ?? '';
  const text = contentType.includes('text/event-stream') && method === 'GET' ? '' : await response.text();
  return { request, response, status: response.status, text, json: parseMcp(text, contentType) };
}

function parseMcp(text, contentType) {
  const payload = contentType.includes('text/event-stream')
    ? text
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice('data:'.length)
        .trim()
    : text;
  try {
    return payload ? JSON.parse(payload) : undefined;
  } catch {
    return undefined;
  }
}

function expectThat(condition, message, exchange) {
  if (!condition) throw new CheckFailure(message, exchange);
}

async function check(name, run) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}: ${error.message}`);
    if (error.exchange) {
      const { request, status, text } = error.exchange;
      console.log(
        `     request:  ${request.method} ${request.url} ${request.body ? JSON.stringify(request.body) : ''}`,
      );
      console.log(`     status:   ${status}`);
      console.log(`     response: ${text.slice(0, 1000)}`);
    }
  }
}

function latestRequest(method, params = {}, id = 1) {
  const headers = {
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': LATEST,
    'mcp-method': method,
  };
  if (method === 'tools/call') headers['mcp-name'] = params.name;
  const meta = { [META.protocolVersion]: LATEST, [META.clientCapabilities]: {}, [META.clientInfo]: CLIENT_INFO };
  return send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } } });
}

function sessionHeaders(version, sessionId) {
  return {
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': version,
    ...(sessionId && { 'mcp-session-id': sessionId }),
  };
}

async function initialize(version) {
  return send('POST', MCP_URL, {
    headers: { accept: 'application/json, text/event-stream' },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO },
    },
  });
}

async function checksWithoutSecret() {
  await check('GET /healthz answers 200', async () => {
    const exchange = await send('GET', new URL('/healthz', values.url).toString());
    expectThat(exchange.status === 200, 'expected 200', exchange);
  });

  await check(`server/discover on ${LATEST}`, async () => {
    const exchange = await latestRequest('server/discover');
    expectThat(exchange.status === 200, 'expected 200', exchange);
    expectThat(exchange.json?.result?.supportedVersions?.includes(LATEST), `expected ${LATEST} supported`, exchange);
  });

  await check(`tools/call on ${LATEST}`, async () => {
    const exchange = await latestRequest('tools/call', { name: 'echo', arguments: { message: 'deploy-gate' } }, 2);
    expectThat(exchange.status === 200, 'expected 200', exchange);
    expectThat(exchange.text.includes('Echo: deploy-gate'), 'expected the echo', exchange);
  });

  if (!values.sessions) return checkOlderClients();

  await check('initialize on 2025-06-18 without MCP_SESSION_SECRET answers 500 SESSION_SECRET_REQUIRED', async () => {
    const exchange = await initialize('2025-06-18');
    expectThat(exchange.status === 500, 'expected 500', exchange);
    expectThat(exchange.text.includes('SESSION_SECRET_REQUIRED'), 'expected SESSION_SECRET_REQUIRED', exchange);
  });
}

async function checkOlderClients() {
  for (const version of ['2025-11-25', '2025-06-18']) {
    await check(`initialize, tools/list and tools/call on ${version}`, async () => {
      const init = await initialize(version);
      expectThat(init.status === 200, 'initialize: expected 200', init);
      const sessionId = init.response.headers.get('mcp-session-id') ?? undefined;
      if (values.sessions) expectThat(sessionId, 'initialize: expected an Mcp-Session-Id', init);
      const headers = sessionHeaders(version, sessionId);
      await send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });

      const list = await send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
      expectThat(list.status === 200, 'tools/list: expected 200', list);
      expectThat(
        list.json?.result?.tools?.some((tool) => tool.name === 'echo'),
        'tools/list: expected echo',
        list,
      );

      const call = await send('POST', MCP_URL, {
        headers,
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'echo', arguments: { message: version } },
        },
      });
      expectThat(call.status === 200, 'tools/call: expected 200', call);
      expectThat(call.text.includes(`Echo: ${version}`), 'tools/call: expected the echo', call);
    });
  }
}

async function checksWithSecret() {
  await checkOlderClients();
  if (!values.sessions) return;

  await check('a session keeps its id across requests', async () => {
    const init = await initialize('2025-06-18');
    const sessionId = init.response.headers.get('mcp-session-id');
    expectThat(init.status === 200 && sessionId, 'initialize: expected 200 with an Mcp-Session-Id', init);
    const headers = sessionHeaders('2025-06-18', sessionId);
    await send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    for (const id of [2, 3]) {
      const list = await send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', id, method: 'tools/list' } });
      expectThat(list.status === 200, `request ${id}: expected 200 in the session`, list);
    }
    const unknown = await send('POST', MCP_URL, {
      headers: sessionHeaders('2025-06-18', 'no-such-session'),
      body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    });
    expectThat(unknown.status >= 400 && unknown.status < 500, 'an unknown session id: expected a 4xx', unknown);
  });

  await check('a standalone GET stream opens in the session', async () => {
    const init = await initialize('2025-06-18');
    const sessionId = init.response.headers.get('mcp-session-id');
    const headers = sessionHeaders('2025-06-18', sessionId);
    await send('POST', MCP_URL, { headers, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    const stream = await send('GET', MCP_URL, { headers: { ...headers, accept: 'text/event-stream' } });
    const contentType = stream.response.headers.get('content-type') ?? '';
    await stream.response.body?.cancel();
    expectThat(
      stream.status === 200 && contentType.includes('text/event-stream'),
      'expected 200 text/event-stream',
      stream,
    );
  });
}

console.log(`Checking ${MCP_URL} (${values.phase}${values.sessions ? ', sessions' : ''})`);
if (values.phase === 'without-secret') await checksWithoutSecret();
else await checksWithSecret();

if (failures.length > 0) {
  console.log(`${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('All checks passed');
