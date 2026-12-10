// Startup of a one-tool server in a fresh process: time to answer `initialize` and the first `tools/call`, and its RSS.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';

import { summarize } from './lib.mjs';

const TIMEOUT_MS = 30_000;
const ENV = { ...process.env, NODE_ENV: 'production', MCP_SESSION_SECRET: 'a'.repeat(64) };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'bench-footprint', version: '1.0.0' },
  },
};
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const CALL = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } };

const elapsed = (started) => performance.now() - started;

function withTimeout(promise, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function rssKiB(pid) {
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim());
}

function assertAnswered(reply, script) {
  if (!reply.includes('"text":"5"')) throw new Error(`${script} answered its first tools/call with ${reply}`);
}

async function measureStdio(cwd, script) {
  const started = performance.now();
  const child = spawn(process.execPath, [script, 'stdio'], { cwd, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const reply = async (id) => {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error(`${script} exited before answering request ${id}:\n${stderr}`);
      if (value.startsWith('{') && JSON.parse(value).id === id) return value;
    }
  };
  try {
    child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
    await withTimeout(reply(1), `${script} initialize`);
    const initializeMs = elapsed(started);
    child.stdin.write(`${JSON.stringify(INITIALIZED)}\n${JSON.stringify(CALL)}\n`);
    assertAnswered(await withTimeout(reply(2), `${script} tools/call`), script);
    return { initializeMs, firstCallMs: elapsed(started), rssKiB: rssKiB(child.pid) };
  } finally {
    child.kill('SIGKILL');
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function accepts(port) {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once('error', () => resolveOpen(false));
  });
}

async function post(port, body, sessionId) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  return fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function measureHttp(cwd, script) {
  const port = await freePort();
  const started = performance.now();
  const child = spawn(process.execPath, [script, 'http', String(port)], { cwd, env: ENV, stdio: 'ignore' });
  try {
    while (!(await accepts(port))) {
      if (elapsed(started) > TIMEOUT_MS || child.exitCode !== null) throw new Error(`${script} never listened`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2));
    }
    const listenMs = elapsed(started);
    const initialize = await post(port, INITIALIZE);
    const sessionId = initialize.headers.get('mcp-session-id');
    await initialize.text();
    const initializeMs = elapsed(started);
    await (await post(port, INITIALIZED, sessionId)).text();
    assertAnswered(await (await post(port, CALL, sessionId)).text(), script);
    return { listenMs, initializeMs, firstCallMs: elapsed(started), rssKiB: rssKiB(child.pid) };
  } finally {
    child.kill('SIGKILL');
  }
}

function measureEmptyNode() {
  const started = performance.now();
  spawnSync(process.execPath, ['-e', '']);
  return { exitMs: elapsed(started) };
}

/** Each subject is `{ cwd, script }`; runs alternate between subjects so drift hits them alike. One warm-up is dropped. */
export async function runStartup(subjects, runs) {
  const transports = { stdio: measureStdio, http: measureHttp };
  const samples = { emptyNode: [] };
  for (let run = -1; run < runs; run++) {
    const emptyNode = measureEmptyNode();
    if (run >= 0) samples.emptyNode.push(emptyNode);
    for (const [name, { cwd, script }] of Object.entries(subjects)) {
      for (const [transport, measure] of Object.entries(transports)) {
        const sample = await measure(cwd, script);
        if (run >= 0) (samples[`${name}.${transport}`] ??= []).push(sample);
      }
    }
  }
  const results = { emptyNode: summarize(samples.emptyNode) };
  for (const name of Object.keys(subjects)) {
    results[name] = Object.fromEntries(
      Object.keys(transports).map((transport) => [transport, summarize(samples[`${name}.${transport}`])]),
    );
  }
  return results;
}
