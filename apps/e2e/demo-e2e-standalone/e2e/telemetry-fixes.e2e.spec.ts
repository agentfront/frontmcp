/**
 * E2E tests for tracing, logging and metrics as a client and an operator see them:
 * - a `traceparent` in a request's `_meta` is the request's trace;
 * - a failed `tools/list` ends its span with ERROR;
 * - `/metrics` prints a counter's description as `# HELP`, also for a counter an ES-module project counts;
 * - `/metrics` with a token answers 200, 401 or 403 by the `Authorization: Bearer` header;
 * - no warning for a `resources/templates/list` that finds no templates;
 * - with logging off, the server prints nothing, the line saying where it listens included;
 * - `health.enabled: false` keeps `GET /health` unless `health.keepLegacyRoute` is false (BC2-021);
 * - `OTEL_EXPORTER_OTLP_ENDPOINT` alone sets up the OTLP export unless `observability.tracing.exportFromEnv` is
 *   false (BC2-048);
 * - in development, with no TracerProvider registered, each span is printed through `@opentelemetry/sdk-trace`, sampled
 *   as `OTEL_TRACES_SAMPLER` says;
 * - the log lines that wait for the next export are sent when the server stops.
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { expect, test, TestServer } from '@frontmcp/testing';

const PROTOCOL = '2026-07-28';

/** The server's output once `text` appears in it, or after `timeoutMs`. */
async function logsWith(server: { getLogs(): string[] }, text: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (!server.getLogs().join('\n').includes(text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return server.getLogs().join('\n');
}

/** A 2026-07-28 tools/call, with `_meta` and the headers the caller passes. */
function callTool(baseUrl: string, name: string, meta: Record<string, unknown>, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'telemetry-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
          ...meta,
        },
      },
    }),
  });
}

/** The JSON a tool answered with, from its text content. */
async function toolJson<T>(response: Response): Promise<T> {
  const body = (await response.json()) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(body.result.content[0].text) as T;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/** The server's output, line by line, without terminal colours. */
const linesOf = (logs: string[]) => logs.join('\n').replace(ANSI, '').split('\n');

test.describe('Tracing, trace context and /metrics', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-telemetry.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
  });

  test("uses a traceparent in _meta as the request's trace, and a traceparent header first", async ({ server }) => {
    const metaTrace = '4bf92f3577b34da6a3ce929d0e0e4736';
    const headerTrace = '0af7651916cd43dd8448eb211c80319c';
    const traceparent = `00-${metaTrace}-00f067aa0ba902b7-01`;

    const fromMeta = await toolJson<{ traceId: string }>(
      await callTool(server.info.baseUrl, 'trace-id', { traceparent }),
    );
    const fromHeader = await toolJson<{ traceId: string }>(
      await callTool(
        server.info.baseUrl,
        'trace-id',
        { traceparent },
        { traceparent: `00-${headerTrace}-b7ad6b7169203331-01` },
      ),
    );

    expect(fromMeta.traceId).toBe(metaTrace);
    expect(fromHeader.traceId).toBe(headerTrace);
  });

  test('ends the span of a tools/list that fails with ERROR', async ({ mcp }) => {
    await mcp.tools.call('set-listing-outage', { broken: true });
    try {
      await expect(mcp.tools.list()).rejects.toThrow();
    } finally {
      await mcp.tools.call('set-listing-outage', { broken: false });
    }

    const result = await mcp.tools.call('list-span-statuses', {});
    expect(result.json<{ statuses: string[] }>().statuses).toContain('error');
  });

  test("prints a counter's description as its # HELP line on /metrics", async ({ mcp, server }) => {
    await mcp.tools.call('place-order', {});

    const scrape = await (await fetch(`${server.info.baseUrl}/metrics`)).text();

    expect(scrape).toContain(
      '# HELP desk_orders_placed_total Orders placed at the help desk\n# TYPE desk_orders_placed_total counter\ndesk_orders_placed_total 1',
    );
  });

  test('logs no warning for a resources/templates/list that finds no templates', async ({ mcp, server }) => {
    await mcp.resources.listTemplates();

    expect(server.getLogs().join('\n')).not.toContain('no resource templates found');
  });
});

// Plain jest: this runs a script, not a server the harness starts
describe('/metrics in an ES-module project', () => {
  it('includes a counter the project counts on the ESM build', () => {
    const run = spawnSync('node', [join(__dirname, '../src/esm-metrics.mjs')], {
      cwd: join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    });

    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('# HELP desk_esm_orders_total Orders counted in an ES-module project');
    expect(run.stdout).toContain('desk_esm_orders_total 3');
  });
});

test.describe('Logging off', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-logging-off.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
  });

  test('prints no "MCP HTTP ... on ..." line', async ({ mcp, server }) => {
    await mcp.tools.list();

    expect(server.getLogs().join('\n')).not.toContain('MCP HTTP');
  });
});

test.describe('The startup line at the default level', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-observability.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
  });

  test('is logged as an INFO record', async ({ server }) => {
    const line = linesOf(server.getLogs()).find((entry) => entry.includes('MCP HTTP ('));
    expect(line).toMatch(/INFO .*MCP HTTP \(node:http\) on 127\.0\.0\.1:\d+/);
  });
});

/** The status of each health path. */
async function healthStatuses(baseUrl: string): Promise<Record<string, number>> {
  const statuses: Record<string, number> = {};
  for (const path of ['/health', '/healthz', '/readyz']) statuses[path] = (await fetch(`${baseUrl}${path}`)).status;
  return statuses;
}

test.describe('/metrics with a token', () => {
  const token = 'e2e-metrics-token';
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-telemetry.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: { FRONTMCP_METRICS_TOKEN: token },
  });

  test('answers 200 for the token, 403 for another and 401 without one', async ({ server }) => {
    const scrape = (authorization?: string) =>
      fetch(`${server.info.baseUrl}/metrics`, { headers: authorization ? { authorization } : {} });

    expect((await scrape(`Bearer ${token}`)).status).toBe(200);
    expect((await scrape(`bearer \t${token}`)).status).toBe(200);
    expect((await scrape('Bearer wrong-token')).status).toBe(403);
    expect((await scrape()).status).toBe(401);
    expect((await scrape(`Basic ${token}`)).status).toBe(401);
    expect((await scrape(`Bearer${'\t'.repeat(4000)}`)).status).toBe(401);
  });
});

// Plain jest: a server that does not start is run as a process
describe('/metrics without metrics.auth', () => {
  it('refuses to start, naming the option and its values', () => {
    const run = spawnSync('npx', ['tsx', 'apps/e2e/demo-e2e-standalone/src/main-telemetry.ts'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, METRICS_AUTH: 'unset', FRONTMCP_METRICS_TOKEN: 'set-but-not-asked-for', PORT: '0' },
    });

    expect(run.status).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain('metrics.enabled is true but metrics.auth is not set');
  });

  it('refuses to create a fetch handler on an edge runtime, before its first request', () => {
    const run = spawnSync('node', [join(__dirname, '../src/esm-metrics.mjs')], {
      cwd: join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NODE_OPTIONS: '', EDGE_RUNTIME: '1', METRICS_AUTH: 'unset' },
    });

    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('metrics.enabled is true but metrics.auth is not set');
  });
});

test.describe('health.enabled: false, by default', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-health-off.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
  });

  test('keeps GET /health only, without a warning', async ({ server }) => {
    expect(await healthStatuses(server.info.baseUrl)).toEqual({ '/health': 200, '/healthz': 404, '/readyz': 404 });
    expect(await (await fetch(`${server.info.baseUrl}/health`)).json()).toEqual({ status: 'ok' });
    expect(linesOf(server.getLogs()).filter((line) => line.includes('keepLegacyRoute'))).toEqual([]);
  });
});

test.describe('health.enabled: false with keepLegacyRoute: false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-health-off.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: { HEALTH_KEEP_LEGACY_ROUTE: 'false' },
  });

  test('answers 404 on /health too, as 1.x did', async ({ server }) => {
    expect(await healthStatuses(server.info.baseUrl)).toEqual({ '/health': 404, '/healthz': 404, '/readyz': 404 });
  });
});

test.describe('Tracing in development, with no TracerProvider registered', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-otlp-env.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: { NODE_ENV: 'development' },
  });

  test('prints each span through @opentelemetry/sdk-trace', async ({ mcp, server }) => {
    await mcp.tools.list();

    const logs = await logsWith(server, '↳ SPAN');
    expect(logs).toMatch(/↳ SPAN .*tools\/list/);
    expect(logs).not.toContain('could not set up development tracing');
  });
});

test.describe('Tracing in development with OTEL_TRACES_SAMPLER=always_off', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-otlp-env.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: { NODE_ENV: 'development', OTEL_TRACES_SAMPLER: 'always_off' },
  });

  test('records no span, as the sampler drops every trace', async ({ mcp, server }) => {
    await mcp.tools.list();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(server.getLogs().join('\n')).not.toContain('↳ SPAN');
  });
});

const OTLP_ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', NODE_ENV: 'test' };

// @opentelemetry/exporter-trace-otlp-http is not installed in this workspace, so the server says what to install
// instead of exporting; a span reaching a collector is covered by the package's unit tests.
test.describe('OTEL_EXPORTER_OTLP_ENDPOINT, by default', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-otlp-env.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: OTLP_ENV,
  });

  test('sets up the OTLP export', async ({ server }) => {
    expect(server.getLogs().join('\n')).toContain('@opentelemetry/exporter-trace-otlp-http');
  });
});

test.describe('OTEL_EXPORTER_OTLP_ENDPOINT with exportFromEnv: false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-otlp-env.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
    env: { ...OTLP_ENV, TRACING_EXPORT_FROM_ENV: 'false' },
  });

  test('exports nothing, as 1.x did', async ({ server }) => {
    expect(server.getLogs().join('\n')).not.toContain('@opentelemetry/exporter-trace-otlp-http');
  });
});

describe('An OTLP log sink, when the server stops', () => {
  it('receives the lines that waited for the next export', async () => {
    const exports: string[] = [];
    const collector = createServer((request, response) => {
      let body = '';
      request.on('data', (part) => (body += part));
      request.on('end', () => {
        exports.push(body);
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    try {
      const server = await TestServer.start({
        command: 'npx tsx apps/e2e/demo-e2e-standalone/src/main-otlp-env.ts',
        project: 'demo-e2e-standalone',
        env: { ...OTLP_ENV, LOG_COLLECTOR: `http://127.0.0.1:${(collector.address() as AddressInfo).port}` },
      });
      expect(exports).toEqual([]);
      await server.stop();
      expect(exports.join()).toContain('"logRecords":[{');
    } finally {
      await new Promise((resolve) => collector.close(resolve));
    }
  });
});
