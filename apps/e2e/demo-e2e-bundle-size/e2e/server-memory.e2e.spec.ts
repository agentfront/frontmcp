/**
 * The memory a one-tool server holds once it has answered its first `tools/call` (#948): its live heap after a full
 * GC, and the new space V8 committed. A change that loads more code or builds more at startup fails here before it
 * reaches a release. The modules it loads and how long it takes are budgeted too (#1623).
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { workspaceRoot } from './helpers/browser-bundle';

// 31.8 MB on the node:http host (34.3 MB on Express), plus 2 MB of headroom. Then +1.2 MB: the MCP SDK v2 (#1475),
// which keeps both protocol eras' codecs and schemas in memory. Then -150 KB: startup schemas built on first use (#1623)
// Then -1.4 MB: a public-mode server leaves @frontmcp/auth unread (#948)
// Then -2.13 MB: the MCP SDK runs from ASCII bundles that load Ajv on demand (#948)
// Then -1.96 MB: zod from one ASCII bundle with its English messages alone (#951)
// Then -840 KB: configs and app metadata parsed with the schemas of the keys they set (#948)
// Then -560 KB: the MCP protocol schemas built on first use (#948)
// Then -2.0 MB: Streamable HTTP served on Node without @hono/node-server or undici (#948)
// Then -700 KB: zlib on first use, esbuild's interop in place, tool metadata parsed by set keys (#948)
// Then -210 KB: flows keep the schemas they name unbuilt (#948)
// Then +354 KB of headroom: when the JIT compiles under load moves the measure by up to 250 KB
// Then -310 KB: the MCP bundles build no schema when they load, and hand ES modules back as they are (#948)
// Then -50 KB: what a public-mode HTTP server never runs moves to chunks/http-extras.js (#948)
// Then -140 KB: a config's http and transport options parsed by the keys they set (#948)
// Then -30 KB: the well-known discovery flows load with the first request each one takes (#948)
// Then -80 KB: lazy-zod stand-ins keep fewer fields (#948)
// Then -300 KB: the sign-in routes, the manifest schemas and the zod facade copy leave a plain server's startup (#948)
// Then -310 KB: FrontMCP's own schemas parse without zod's JIT (#948)
// Then +620 KB of headroom: Linux CI measures about 0.55 MB more than macOS (25.44 MB there for the 24.9 MB measured
// here a step before), and macOS measures 23.9 MB here
// Then +100 KB: the sign-in options, callers named with their issuer, and the npm updates with the MCP SDK 2.6.0 (Linux CI
// measures 24.82 MB)
// Then +30 KB: whom a session counts for, and the hosts an embedded listener answers under
// Then +250 KB: V8's table of the SDK bundle's top-level names doubled (+131 KB), and one rule for the apps a token names
// Then +59 KB: each caller's work in a request of its own, and shared work outside every request
// Then +36 KB: every registered hook listed, and the hooks each entry registered
// Then +25 KB: one rule for who a caller named in process is, and the connections that share a session id
// Then +30 KB: task status and roots questions sent by connection, with headroom: Linux CI measured 3 KB above the
// budget before
// Then +10 KB: a stop that closes each connection as soon as its answer is out (#2262), with headroom: Linux CI measured
// 424 bytes above the budget before
// Then +35 KB: the options of an `id-jag` entry and their startup checks (+19 KB), with headroom: Linux CI measured 22 KB
// above the budget before
// Then +40 KB: one rule for the hooks of a provider, startup errors for hooks that never run, and lazy apps that wait
// (+37 KB)
// Then +16 KB: the callbacks resolveIssuer and resolvePerson
// Then +115 KB: the steps a `pattern` of a schema takes to match a text are counted before it is matched (+111 KB)
// Then +33 KB: the event store that keeps the plain stream names (+3 KB), with headroom: Linux CI measured 3 KB above the
// budget before
// Then +14 KB: more forms of a $ref are followed, and one end for the work on all patterns of a schema
// Then +40 KB: large inputs name their first problems only
// Then +61 KB: one order for checking a value with a JSON Schema, with a count of its reads, and 11 KB of room
// Then +32 KB: remote answers whose schema can't be checked (+3 KB), and 0.1 % over the highest value of Linux CI, which
// measured 25,696,984: its runs of the same files differ by some KB
// Then +33 KB: a session on a Worker that goes on after a restart, and 0.1 % over the highest value of Linux CI, which
// measured 25,733,008
// Then +75 KB: questions, events, jobs and idempotent results in a Worker's stores (+52 KB), and files in it (+21 KB)
// Then +39 KB: used DPoP proofs and uploads in a store all instances read, and the refusal of a script as a job
// Then +102 KB: background runs on a Worker, with headroom: Linux CI measured 58 KB above the budget before
// Then +36 KB: work that the clock of a Worker does in each part of a server, and messages for a session held elsewhere
// Then +110 KB: the same, as Linux CI measures 250 KB more than a Mac: 60 KB of headroom over its highest value,
// 26,058,704, and 2 KB for work of the clock that fails
// Then +9 KB: changes that go to the open streams of other isolates
// Then +25 KB: a server or a request without sessions, which needs no session secret
// Then +76 KB: work that goes on after the request that started it, links of remote apps, and state kept per server name:
// 60 KB of headroom over the highest value of Linux CI, 26,170,568
// Then +150 KB: tasks, skills and pages of remote servers: 70 KB of headroom over the highest value of Linux CI, 26,310,160
// Then +118 KB: people signed in at remote apps, keys of clients, and the apps a machine client may use (+117 KB)
// Then +140 KB: the rules, hosts, tokens, sessions and limits of #2458: 60 KB of headroom over the value of Linux CI,
// 26,578,096
// Then +309 KB: limits on idempotent results, unread streams, client data and lists of remotes, and credentials found in
// each form an answer writes them in: 60 KB of headroom over the value of Linux CI, 26,887,872
const LIVE_HEAP_MAX_BYTES = 26_948_000;
// 16 MiB, the official SDK's and V8's default, after the full GC of this measurement too: since the GC that grows
// the young generation to 8 MiB semi-spaces, 6.3 MB survives, under the 8 MiB that would double it again (#948)
// Then 32 MiB: what survives that GC now sits at the 8 MiB edge, so V8 doubles it on some runs (2 of 6 on main)
const NEW_SPACE_MAX_BYTES = 33_554_432;
// And 16 MiB before that GC: startup and the first tools/call leave new space at V8's default (#948)
const NEW_SPACE_BEFORE_GC_MAX_BYTES = 16_777_216;
// require('@frontmcp/sdk') alone: 22.9 MB, its cold chunks and @frontmcp/auth unread (#948), plus 1.5 MB of headroom.
// Then +1.3 MB: the MCP SDK v2 (#1475). New space doubles to 32 MiB while it runs. Then -254 KB: schemas built on first
// use (#1623)
// Then -2.02 MB: the MCP SDK from ASCII bundles, Ajv on demand, the events and skills clients in a cold chunk (#948)
// Then -3.42 MB: zod's English messages alone, configs parsed by set keys, the MCP schemas on first use (#948, #951)
// Then -260 KB: the SDK's namespace exported in place, without a getter per export (#948)
// Then -330 KB: flows keep the schemas they name unbuilt (#948)
// Then +188 KB of headroom: when the JIT compiles under load moves the measure
// Then -1.28 MB: the MCP bundles build no schema at load, lazy-zod stand-ins keep fewer fields, and the manifest
// schemas and the zod facade copy leave startup (#948)
// Then +480 KB of headroom: Linux CI measures about 0.5 MB more than macOS, which measures 18.3 MB here
// Then +62 KB: the 'wag' entry schema, its config checks and constants in @frontmcp/auth/schemas (#2008)
// Then +12 KB: a caller named by the issuer of its subject (subjectIssuerOf, principalScopeIdentity) (#2026)
// Then +5 KB: a client IP read in one spelling per address (normalizeIp) (#1975)
// Then +16 KB: the tasks:update flow and TaskUpdateRefusedError (#2023)
// Then +16 KB: the concurrent subscribe answer, EventSubscribeConflictError and the client resend (#2063)
// Then +6 KB: the request Host checks and TransparentAudienceRequiredError
// Then +12 KB: the 1.15.x batch: one transport per stateless request, bounded stores, sign-in checks and warnings
// Then +5 KB: the publish endpoint's tenant check, required metrics auth and remote sessions per caller
// Then +16 KB: channel audiences, reply tokens, required webhook sender checks and per-IP counting
// Then +2 KB: a two-way channel message sent to each session by its id, the landing page counted per client IP
// Then +2 KB: development mode, sign-in, tenant and incremental-grant defaults
// Then +12 KB: an event's priority, and delivery slots reserved for high priority (#2128)
// Then +34 KB: the helpers that capture and leave a request's async context (+20 KB), and escapeHiddenCharacters and
// redactSecrets (+10 KB)
// Then +8 KB: the start and end of a sign-in, and the confirmation code of a connect page
// Then +40 KB: a caller named with the issuer of its sign-in, and the confirmation code of a refusal a tool threw
// Then +42 KB: the MCP SDK 2.6.0: its new code (+32 KB), and stand-ins for the lists whose issues it caps (+10 KB)
// Then +10 KB: which `initialize` opens a hosted session, and the ids it issues
// Then +60 KB of headroom: Linux CI measures up to 17 KB above the budget that macOS measured
// Then +200 KB: V8's table of the SDK bundle's top-level names doubled (+131 KB), and one rule for the apps a token names
// Then +36 KB: each caller's work in a request of its own, and shared work outside every request
// Then +54 KB: the key prefix from the server's name, with headroom: Linux CI measured 13 KB above the budget before
// Then +40 KB: one rule for who a caller named in process is, and the connections that share a session id. With headroom:
// Linux CI measured 1 KB above the budget before
// Then +10 KB of headroom: Linux CI measured 2 KB below the budget before (#2262)
// Then +30 KB: the options of an `id-jag` entry and their startup checks (+18 KB), with headroom: Linux CI measured 16 KB
// above the budget before
// Then +50 KB: one rule for the hooks of a provider, startup errors for hooks that never run, and lazy apps that wait
// (+33 KB). With headroom: Linux CI measured 4 KB above the budget before, and some runs measure 20 KB more than others
// Then +13 KB: the callbacks resolveIssuer and resolvePerson
// Then +110 KB: the steps a `pattern` of a schema takes to match a text are counted before it is matched (+103 KB)
// Then +20 KB of headroom: some runs measure 20 KB more than others, and Linux CI was 24 KB below the budget
// Then +21 KB: more forms of a $ref are followed, and one end for the work on all patterns of a schema
// Then +21 KB: large inputs name their first problems only
// Then +51 KB: one order for checking a value with a JSON Schema, with a count of its reads, and 10 KB of room
// Then +21 KB: remote answers whose schema can't be checked (+3 KB), and 0.1 % over the highest value of Linux CI, which
// measured 20,013,712: its runs of the same files differ by some KB
// Then +14 KB: a session on a Worker that goes on after a restart, and 0.1 % over the highest value of Linux CI, which
// measured 20,030,400
// Then +76 KB: questions, events, jobs and idempotent results in a Worker's stores (+59 KB), and files in it (+17 KB)
// Then +43 KB: used DPoP proofs and uploads in a store all instances read, and the refusal of a script as a job
// Then +80 KB: background runs on a Worker, with headroom: Linux CI measured 39 KB above the budget before
// Then +35 KB: the same (+5 KB), while the clock and the sender of those messages load on first use, and headroom: some
// runs measure 30 KB more than others
// Then +20 KB: 60 KB of headroom over the highest value of Linux CI, 20,243,008
// Then +138 KB: work that goes on after the request that started it, links of remote apps, and state kept per server
// name: 60 KB of headroom over the highest value of Linux CI, 20,383,032
// Then +122 KB: the client side of tasks and skills: 60 KB of headroom over the value of Linux CI, 20,504,968
// Then +70 KB: the options of keys and of people signed in at remote apps
// Then +108 KB: the rules, hosts, tokens, sessions and limits of #2458: 60 KB of headroom over the value of Linux CI,
// 20,682,848
// Then +241 KB: the same, while the limits of streams load on first use: 60 KB of headroom over the value of Linux CI,
// 20,923,272
const REQUIRE_LIVE_HEAP_MAX_BYTES = 20_984_000;
// The modules each loads, measured: one more eager package or chunk fails here (#1623). Then 25 and 29: the MCP SDK
// and zod run from bundles, and the Node server from @frontmcp/protocol's own transport (#948, #951)
const REQUIRE_MODULES_MAX = 25;
const SERVER_MODULES_MAX = 29;
// About 300 ms on a laptop: these catch a startup that got several times slower, not noise (#1623)
const REQUIRE_MAX_MS = 1_500;
const FIRST_CALL_MAX_MS = 3_000;

interface Measurement {
  liveHeap: number;
  newSpace: number;
  /** New space before the full GC that measures the live heap. */
  newSpaceBeforeGc: number;
  rss: number;
  modules: number;
  /** The packages of the server's loaded modules, by name. */
  packages: string[];
  /** Whether Node's fetch implementation was loaded, with the `report-undici.cjs` preload. */
  undiciLoaded?: boolean;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolvePort(port));
    });
  });
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once('error', () => resolveOpen(false));
  });
}

/** The JSON-RPC message of a reply, sent as JSON or as the data of an SSE event. */
async function jsonRpcReply(response: Response): Promise<{ id?: unknown; result?: unknown; error?: unknown }> {
  const text = await response.text();
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(text);
  const data = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  return JSON.parse(data[data.length - 1]);
}

/** Asks the server for its measurement; fails when it exits or the message can't be sent. */
function measure(server: ChildProcess): Promise<Measurement> {
  return new Promise<Measurement>((resolveMeasure, reject) => {
    const settle = (): void => {
      server.off('message', onMessage);
      server.off('exit', onExit);
      server.off('error', onError);
    };
    const onMessage = (message: unknown): void => {
      settle();
      resolveMeasure(message as Measurement);
    };
    const onExit = (code: number | null, signal: string | null): void => {
      settle();
      reject(new Error(`the server exited (${signal ?? code}) before it measured`));
    };
    const onError = (error: Error): void => {
      settle();
      reject(error);
    };
    server.on('message', onMessage);
    server.on('exit', onExit);
    server.on('error', onError);
    server.send('measure', (error) => {
      if (error) onError(error);
    });
  });
}

async function post(port: number, body: unknown, sessionId?: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  return fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers, body: JSON.stringify(body) });
}

/** Starts the one-tool server and makes its first `tools/call`, which must answer 5. */
async function startAndCall(
  execArgv: string[] = [],
): Promise<{ server: ChildProcess; firstCallMs: number; port: number; sessionId: string | null }> {
  const port = await freePort();
  const started = performance.now();
  const server = fork(
    resolve(__dirname, 'helpers', 'one-tool-server.cjs'),
    [resolve(workspaceRoot, 'libs/sdk/dist/index.js'), String(port)],
    {
      execArgv: ['--expose-gc', ...execArgv],
      env: { ...process.env, NODE_ENV: 'production', MCP_SESSION_SECRET: 'a'.repeat(64) },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  try {
    const deadline = Date.now() + 30_000;
    while (!(await accepts(port))) {
      if (Date.now() > deadline) throw new Error('the server never listened');
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }

    const initialize = await post(port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory', version: '1' } },
    });
    const sessionId = initialize.headers.get('mcp-session-id');
    await initialize.text();
    await (await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
    const call = await post(
      port,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } },
      sessionId,
    );
    const reply = await jsonRpcReply(call);
    expect(reply).toMatchObject({ id: 2, result: { content: [{ type: 'text', text: '5' }] } });
    expect((reply.result as { isError?: boolean }).isError).not.toBe(true);
    return { server, firstCallMs: performance.now() - started, port, sessionId };
  } catch (error) {
    // The caller gets no child to stop when the first call fails
    server.kill('SIGKILL');
    throw error;
  }
}

describe('a one-tool server after its first tools/call', () => {
  let server: ChildProcess | undefined;

  afterEach(() => {
    server?.kill('SIGKILL');
  });

  it('keeps its live heap and new space within their budgets', async () => {
    ({ server } = await startAndCall());
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));

    const measured = await measure(server);
    process.stdout.write(
      `one-tool server after its first tools/call: live heap ${measured.liveHeap.toLocaleString('en-US')} bytes ` +
        `(budget ${LIVE_HEAP_MAX_BYTES.toLocaleString('en-US')}), new space ${measured.newSpace.toLocaleString('en-US')} ` +
        `(budget ${NEW_SPACE_MAX_BYTES.toLocaleString('en-US')}), ${measured.newSpaceBeforeGc.toLocaleString('en-US')} ` +
        `before that GC (budget ${NEW_SPACE_BEFORE_GC_MAX_BYTES.toLocaleString('en-US')}), ` +
        `RSS ${measured.rss.toLocaleString('en-US')}\n`,
    );
    expect(measured.liveHeap).toBeLessThanOrEqual(LIVE_HEAP_MAX_BYTES);
    expect(measured.newSpace).toBeLessThanOrEqual(NEW_SPACE_MAX_BYTES);
    expect(measured.newSpaceBeforeGc).toBeLessThanOrEqual(NEW_SPACE_BEFORE_GC_MAX_BYTES);
    // A server whose routes are all FrontMCP's own runs on the node:http host
    expect(measured.packages).not.toContain('express');
    expect(measured.packages).not.toContain('body-parser');
    // and the MCP SDK from @frontmcp/protocol's bundles (#948)
    expect(measured.packages.filter((name) => name.startsWith('@modelcontextprotocol/'))).toEqual([]);
  });

  it('serves on the built-in host with express, cors, raw-body and content-type missing (#1539)', async () => {
    ({ server } = await startAndCall(['--require', resolve(__dirname, 'helpers', 'without-http-packages.cjs')]));

    const { packages } = await measure(server);
    for (const name of ['express', 'cors', 'body-parser']) {
      expect(packages).not.toContain(name);
    }
  });

  it('answers its first tools/call within its time budget, with its modules within theirs', async () => {
    let firstCallMs: number;
    ({ server, firstCallMs } = await startAndCall());

    const { modules } = await measure(server);
    process.stdout.write(
      `one-tool server: first tools/call after ${Math.round(firstCallMs)} ms (budget ${FIRST_CALL_MAX_MS}), ` +
        `${modules} modules (budget ${SERVER_MODULES_MAX})\n`,
    );
    expect(firstCallMs).toBeLessThanOrEqual(FIRST_CALL_MAX_MS);
    expect(modules).toBeLessThanOrEqual(SERVER_MODULES_MAX);
  });
});

describe('the Streamable HTTP transport of a Node server (#948)', () => {
  let server: ChildProcess | undefined;

  afterEach(() => {
    server?.kill('SIGKILL');
  });

  it("answers its first tools/call without loading Node's fetch implementation", async () => {
    ({ server } = await startAndCall(['--require', resolve(__dirname, 'helpers', 'report-undici.cjs')]));

    const { undiciLoaded } = await measure(server);
    expect(undiciLoaded).toBe(false);
  });

  it('keeps a GET event stream open until the client leaves', async () => {
    let port: number;
    let sessionId: string | null;
    ({ server, port, sessionId } = await startAndCall());
    const left = new AbortController();

    const stream = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId ?? '', 'mcp-protocol-version': '2025-11-25' },
      signal: left.signal,
    });

    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    left.abort();
    // The server still answers once the stream's client has gone
    const ping = await post(port, { jsonrpc: '2.0', id: 3, method: 'ping' }, sessionId);
    expect(await jsonRpcReply(ping)).toMatchObject({ id: 3, result: {} });
  });
});

describe("require('@frontmcp/sdk')", () => {
  it('keeps its live heap within its budget', () => {
    const script = [
      `require(${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))});`,
      // One GC leaves up to 400 KB that the next one frees
      'globalThis.gc();',
      'globalThis.gc();',
      'process.stdout.write(String(process.memoryUsage().heapUsed));',
    ].join('');
    const liveHeap = Number(
      execFileSync(process.execPath, ['--expose-gc', '-e', script], {
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'production' },
      }),
    );
    process.stdout.write(
      `require('@frontmcp/sdk'): live heap ${liveHeap.toLocaleString('en-US')} bytes ` +
        `(budget ${REQUIRE_LIVE_HEAP_MAX_BYTES.toLocaleString('en-US')})\n`,
    );
    expect(liveHeap).toBeLessThanOrEqual(REQUIRE_LIVE_HEAP_MAX_BYTES);
  });

  it('loads its modules within their budget and time', () => {
    const script = [
      'const started=process.hrtime.bigint();',
      `require(${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))});`,
      'const requireMs=Number(process.hrtime.bigint()-started)/1e6;',
      'process.stdout.write(JSON.stringify({requireMs,modules:Object.keys(require.cache).length}));',
    ].join('');
    const { requireMs, modules } = JSON.parse(
      execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'production' },
      }),
    );
    process.stdout.write(
      `require('@frontmcp/sdk'): ${Math.round(requireMs)} ms (budget ${REQUIRE_MAX_MS}), ${modules} modules ` +
        `(budget ${REQUIRE_MODULES_MAX})\n`,
    );
    expect(requireMs).toBeLessThanOrEqual(REQUIRE_MAX_MS);
    expect(modules).toBeLessThanOrEqual(REQUIRE_MODULES_MAX);
  });
});

describe('the startup benchmark (scripts/bench-startup.mjs)', () => {
  it('measures FrontMCP and the official MCP SDK the same way, and writes the medians as JSON', () => {
    const outputDirectory = mkdtempSync(join(tmpdir(), 'bench-startup-'));
    try {
      const out = join(outputDirectory, 'startup.json');
      execFileSync(
        process.execPath,
        [resolve(workspaceRoot, 'scripts/bench-startup.mjs'), '--runs', '1', '--out', out],
        {
          encoding: 'utf8',
        },
      );
      const report = JSON.parse(readFileSync(out, 'utf8'));
      expect(report).toMatchObject({ runs: 1, node: process.version });
      for (const subject of [report.frontmcp, report.officialSdk]) {
        expect(subject.require).toEqual({
          processMs: expect.any(Number),
          requireMs: expect.any(Number),
          modules: expect.any(Number),
          liveHeap: expect.any(Number),
        });
        expect(subject.oneToolServer).toEqual({
          listenMs: expect.any(Number),
          firstCallMs: expect.any(Number),
          liveHeap: expect.any(Number),
          newSpace: expect.any(Number),
          newSpaceBeforeGc: expect.any(Number),
          rss: expect.any(Number),
          modules: expect.any(Number),
          loadedBytes: expect.any(Number),
        });
        expect(subject.oneToolServer.firstCallMs).toBeGreaterThanOrEqual(subject.oneToolServer.listenMs);
      }
      expect(report.frontmcp.oneToolServer.modules).toBeLessThanOrEqual(SERVER_MODULES_MAX);
    } finally {
      rmSync(outputDirectory, { recursive: true, force: true });
    }
  }, 60_000);
});
