#!/usr/bin/env node
// Startup benchmark of a one-tool server on FrontMCP and the official MCP SDK (#1623): node scripts/bench-startup.mjs [--runs 5] [--out <file>]
// The JSON holds, per subject, the median of each field over the runs (bytes, milliseconds, counts):
// - require: processMs (the whole `node -e`), requireMs, modules loaded, liveHeap (heapUsed after a full GC);
// - oneToolServer, read over IPC 1 s after its first tools/call: listenMs and firstCallMs from fork, liveHeap after a
//   full GC, newSpace (V8's committed young generation: 16 MiB is its default, 32 MiB means startup doubled it, #948),
//   newSpaceBeforeGc (the same before that full GC, which promotes every young object and can double it), rss, modules
//   and loadedBytes (the size of their files).
import { execFileSync, fork } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helpers = path.join(workspaceRoot, 'apps/e2e/demo-e2e-bundle-size/e2e/helpers');
const sdkEntry = path.join(workspaceRoot, 'libs/sdk/dist/index.js');
const requireFromHelpers = createRequire(path.join(helpers, 'official-one-tool-server.cjs'));
const STARTUP_TIMEOUT_MS = 30_000;

export const SUBJECTS = {
  frontmcp: {
    entry: sdkEntry,
    server: (port) => [path.join(helpers, 'one-tool-server.cjs'), [sdkEntry, String(port)]],
  },
  officialSdk: {
    entry: requireFromHelpers.resolve('@modelcontextprotocol/server'),
    server: (port) => [path.join(helpers, 'official-one-tool-server.cjs'), [String(port)]],
  },
};

export function parseArgs(argv) {
  const options = { runs: 5, out: path.join(workspaceRoot, 'perf-results/startup.json') };
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (flag === '--runs') options.runs = Number(value);
    else if (flag === '--out') options.out = path.resolve(value);
    else throw new Error(`unknown option ${flag}`);
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error('--runs takes a whole number from 1');
  return options;
}

export function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** The median of each numeric field across the samples. */
export function summarize(samples) {
  const fields = Object.keys(samples[0]).filter((field) => typeof samples[0][field] === 'number');
  return Object.fromEntries(fields.map((field) => [field, median(samples.map((sample) => sample[field]))]));
}

/** `require()` of the package in a fresh process: its own time, the whole process's, modules and live heap. */
function measureRequire(entry) {
  const script = [
    'const started=process.hrtime.bigint();',
    `require(${JSON.stringify(entry)});`,
    'const requireMs=Number(process.hrtime.bigint()-started)/1e6;',
    'globalThis.gc();',
    'process.stdout.write(JSON.stringify({requireMs,modules:Object.keys(require.cache).length,liveHeap:process.memoryUsage().heapUsed}));',
  ].join('');
  const started = performance.now();
  const output = execFileSync(process.execPath, ['--expose-gc', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const measured = JSON.parse(output);
  return { processMs: Math.round(performance.now() - started), ...measured, requireMs: Math.round(measured.requireMs) };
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

function measureOverIpc(child) {
  return new Promise((resolveMeasure, reject) => {
    child.once('message', resolveMeasure);
    child.once('exit', (code, signal) => reject(new Error(`the server exited (${signal ?? code}) before it measured`)));
    child.send('measure');
  });
}

/** A fresh one-tool server: time to listen and to answer its first `tools/call`, then its memory after a second. */
async function measureServer(subject) {
  const port = await freePort();
  const [script, args] = subject.server(port);
  const started = performance.now();
  const child = fork(script, args, {
    execArgv: ['--expose-gc'],
    env: { ...process.env, NODE_ENV: 'production', MCP_SESSION_SECRET: 'a'.repeat(64) },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    while (!(await accepts(port))) {
      if (performance.now() - started > STARTUP_TIMEOUT_MS) throw new Error(`${script} never listened`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    const listenMs = Math.round(performance.now() - started);
    const initialize = await post(port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bench', version: '1' } },
    });
    const sessionId = initialize.headers.get('mcp-session-id');
    await initialize.text();
    await (await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
    const call = await post(
      port,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } },
      sessionId,
    );
    const reply = await call.text();
    const firstCallMs = Math.round(performance.now() - started);
    if (!reply.includes('"text":"5"')) throw new Error(`${script} answered its first tools/call with ${reply}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
    const { liveHeap, newSpace, newSpaceBeforeGc, rss, modules, loadedBytes } = await measureOverIpc(child);
    return { listenMs, firstCallMs, liveHeap, newSpace, newSpaceBeforeGc, rss, modules, loadedBytes };
  } finally {
    child.kill('SIGKILL');
  }
}

export async function runBenchmark({ runs }) {
  const results = {};
  for (const [name, subject] of Object.entries(SUBJECTS)) {
    const requireSamples = [];
    const serverSamples = [];
    for (let run = 0; run < runs; run++) {
      requireSamples.push(measureRequire(subject.entry));
      serverSamples.push(await measureServer(subject));
    }
    results[name] = { require: summarize(requireSamples), oneToolServer: summarize(serverSamples) };
  }
  const sdkVersion = JSON.parse(readFileSync(path.join(workspaceRoot, 'libs/sdk/package.json'), 'utf8')).version;
  return {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()}-${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    runs,
    sdkVersion,
    ...results,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  const report = await runBenchmark(options);
  mkdirSync(path.dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\nwritten to ${options.out}\n`);
}
