/**
 * A shared local server exits on its own: drained by a session of a newer version, idle, or once its checkout is
 * removed. It then refuses new requests as `exiting`, lets those in flight finish, and removes its record and socket.
 */
import 'reflect-metadata';

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { createSharedServerNonce, deriveSharedServerKeys } from '@frontmcp/auth';
import {
  App,
  FrontMcpInstance,
  HttpRoute,
  HttpRouteContext,
  LogLevel,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type HttpOutput,
} from '@frontmcp/sdk';

import { openStream, post } from '../../../../libs/sdk/src/__test-utils__/helpers/shared-session-client';
import {
  httpEndpoint,
  identifySharedServer,
  SHARED_DRAIN_PATH,
  SHARED_IDENTIFY_PATH,
  SHARED_STATE_HEADER,
  unixEndpoint,
} from '../../../../libs/sdk/src/shared/shared-endpoint';
import {
  readServerRecord,
  sharedServerFiles,
  type SharedServerRecord,
} from '../../../../libs/sdk/src/shared/shared-files';
import {
  serveShared,
  type ServeSharedOptions,
  type SharedServerHandle,
} from '../../../../libs/sdk/src/shared/shared-serve';
import { parseSharedServerOptions } from '../../../../libs/sdk/src/shared/shared-server.options';

@Tool({ name: 'slow', inputSchema: {} })
class SlowTool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return { finished: true };
  }
}

@App({ id: 'exit', name: 'Exit', tools: [SlowTool] })
class ExitApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'shared-exit-spec', version: '1.0.0' },
  apps: [ExitApp],
  logging: { level: LogLevel.Off, enableConsole: false },
};

/** The paths whose slow route handlers started, and those that ran to their end. */
const startedRoutes: string[] = [];
const finishedRoutes: string[] = [];

/** What a slow route handler waits for once started: one second, unless a test holds it until it releases it. */
const ONE_SECOND = () => new Promise<void>((resolve) => setTimeout(resolve, 1_000));
let routeHold: () => Promise<void> = ONE_SECOND;

/** Run a slow route handler for `routePath`: it starts, waits for the hold, and ends. */
async function slowRoute(routePath: string): Promise<void> {
  startedRoutes.push(routePath);
  await routeHold();
  finishedRoutes.push(routePath);
}

/** A page for holders of the server's token that takes longer to answer than the server's idle time. */
@HttpRoute({ method: 'GET', path: '/slow-page', auth: 'bearer' })
class SlowPageRoute extends HttpRouteContext {
  async handle(): Promise<HttpOutput> {
    await slowRoute('/slow-page');
    return { kind: 'text', status: 200, body: 'the page', contentType: 'text/plain; charset=utf-8' };
  }
}

/** The same page for anyone. */
@HttpRoute({ method: 'GET', path: '/slow-public', auth: 'public' })
class SlowPublicPageRoute extends HttpRouteContext {
  async handle(): Promise<HttpOutput> {
    await slowRoute('/slow-public');
    return { kind: 'text', status: 200, body: 'the public page', contentType: 'text/plain; charset=utf-8' };
  }
}

@App({ id: 'pages', name: 'Pages', tools: [SlowTool], routes: [SlowPageRoute, SlowPublicPageRoute] })
class PagesApp {}

const routesConfig: FrontMcpConfigInput = {
  ...config,
  apps: [PagesApp],
  http: {
    port: 1,
    routes: [
      {
        method: 'GET',
        path: '/slow-plain',
        auth: true,
        handler: async (_request, response) => {
          await slowRoute('/slow-plain');
          response.status(200).json({ plain: true });
        },
      },
    ],
  },
};

/** GET a path of a shared server on loopback HTTP, on a connection of its own, with the server's token. */
function get(record: SharedServerRecord, urlPath: string): Promise<{ status: number; body: string }> {
  const headers = { authorization: `Bearer ${deriveSharedServerKeys(record.secret).token}` };
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port: record.port, path: urlPath, headers, agent: false },
      (response) => {
        let text = '';
        response.on('data', (chunk: Buffer) => (text += chunk.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
      },
    );
    request.on('error', reject);
  });
}

const create = (parsed: ConstructorParameters<typeof FrontMcpInstance>[0]) => new FrontMcpInstance(parsed);

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'exit-spec', version: '1.0.0' } },
};

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

// Each test starts real servers, with their SQLite start lock, and attaches sessions to them.
jest.setTimeout(20_000);

posixOnly('a shared local server exiting on its own', () => {
  let home: string;
  let previousHome: string | undefined;
  let servers: SharedServerHandle[];
  let exit: jest.Mock;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-shared-exit-'));
    previousHome = process.env['FRONTMCP_HOME'];
    process.env['FRONTMCP_HOME'] = home;
    servers = [];
    exit = jest.fn();
    routeHold = ONE_SECOND;
    startedRoutes.length = 0;
    finishedRoutes.length = 0;
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
    if (previousHome === undefined) delete process.env['FRONTMCP_HOME'];
    else process.env['FRONTMCP_HOME'] = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function serve(
    transport: 'unix' | 'http',
    shared: Record<string, unknown> = {},
    overrides: Partial<ServeSharedOptions> = {},
  ): Promise<SharedServerRecord> {
    const options = parseSharedServerOptions({
      key: 'spec',
      transport,
      idleTimeoutMs: false,
      checkout: false,
      ...shared,
    });
    servers.push(await serveShared({ config, options, create, exit, watchIntervalMs: 50, ...overrides }));
    const record = await readServerRecord(sharedServerFiles('spec'));
    if (!record) throw new Error('the shared server wrote no record');
    return record;
  }

  async function initialized(record: SharedServerRecord, token: string): Promise<Record<string, string>> {
    const answer = await post(record, record.path, { authorization: `Bearer ${token}` }, initialize);
    expect(answer.status).toBe(200);
    return { authorization: `Bearer ${token}`, 'mcp-session-id': String(answer.headers['mcp-session-id']) };
  }

  describe('its drain endpoint', () => {
    it('refuses a drain without its token', async () => {
      const record = await serve('http');

      expect((await post(record, SHARED_DRAIN_PATH, {}, { version: '2.0.0' })).status).toBe(401);
      expect(
        (await post(record, SHARED_DRAIN_PATH, { authorization: 'Bearer wrong' }, { version: '2.0.0' })).status,
      ).toBe(401);
      expect(exit).not.toHaveBeenCalled();
    });

    it.each([
      ['the same version', '1.0.0'],
      ['an older version', '0.9.0'],
      ['a version it can not order', 'nightly'],
    ])('never lets a session of %s make it exit, and keeps serving', async (_, version) => {
      const record = await serve('http');
      const { token } = deriveSharedServerKeys(record.secret);

      const answer = await post(record, SHARED_DRAIN_PATH, { authorization: `Bearer ${token}` }, { version });

      expect(answer.status).toBe(409);
      expect(JSON.parse(answer.body)).toEqual({
        error: 'only a session of a newer version replaces this server',
        version: '1.0.0',
      });
      await initialized(record, token);
      expect(fs.existsSync(sharedServerFiles('spec').recordFile)).toBe(true);
      expect(exit).not.toHaveBeenCalled();
    });

    it('refuses a drain that does not say its version', async () => {
      const record = await serve('http');
      const { token } = deriveSharedServerKeys(record.secret);
      for (const body of [
        {},
        { version: 42 },
        { version: '' },
        { version: '1'.repeat(257) },
        { version: '9.0.0\nx' },
      ]) {
        expect((await post(record, SHARED_DRAIN_PATH, { authorization: `Bearer ${token}` }, body)).status).toBe(400);
      }
    });

    it('drains for a newer session: refuses new requests, finishes the one in flight, then exits', async () => {
      const record = await serve('http');
      const { token } = deriveSharedServerKeys(record.secret);
      const session = await initialized(record, token);
      const inFlight = post(record, record.path, session, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'slow', arguments: {} },
      });
      await new Promise((resolve) => setTimeout(resolve, 200));

      const drained = await post(record, SHARED_DRAIN_PATH, { authorization: `Bearer ${token}` }, { version: '2.0.0' });
      expect(drained.status).toBe(202);
      await waitUntil(() => !fs.existsSync(sharedServerFiles('spec').recordFile), 'the record to be removed');

      const keptAlive = new http.Agent({ keepAlive: true });
      const listTools = { jsonrpc: '2.0', id: 3, method: 'tools/list' };
      const refused = await post(record, record.path, session, listTools, keptAlive);
      keptAlive.destroy();
      expect(refused.status).toBe(503);
      expect(refused.headers[SHARED_STATE_HEADER]).toBe('exiting');
      expect(refused.headers['connection']).toBe('close');
      const challenge = await post(record, SHARED_IDENTIFY_PATH, {}, { nonce: createSharedServerNonce() });
      expect(challenge.status).toBe(503);
      expect(challenge.headers[SHARED_STATE_HEADER]).toBe('exiting');
      const { proofKey } = deriveSharedServerKeys(record.secret);
      const endpoint =
        record.port === undefined ? unixEndpoint(sharedServerFiles('spec').socketPath) : httpEndpoint(record.port);
      expect(await identifySharedServer(endpoint, proofKey)).toEqual({ outcome: 'exiting', proven: true });

      const finished = await inFlight;
      expect(finished.status).toBe(200);
      expect(finished.body).toContain('finished');
      await waitUntil(() => exit.mock.calls.length > 0, 'the server to exit');
      expect(exit).toHaveBeenCalledWith(0);
      servers.pop();
    });
  });

  describe.each(['unix', 'http'] as const)('over %s', (transport) => {
    it('exits once it had no request for its idle time, removing its record and socket', async () => {
      await serve(transport, { idleTimeoutMs: 300 });
      const files = sharedServerFiles('spec');
      expect(exit).not.toHaveBeenCalled();

      await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');

      expect(exit).toHaveBeenCalledWith(0);
      expect(fs.existsSync(files.recordFile)).toBe(false);
      expect(fs.existsSync(files.socketPath)).toBe(false);
      servers.pop();
    });

    it('exits once its checkout is removed', async () => {
      const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-shared-checkout-'));
      await serve(transport, { checkout });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(exit).not.toHaveBeenCalled();

      fs.rmSync(checkout, { recursive: true, force: true });
      await waitUntil(() => exit.mock.calls.length > 0, 'the server to exit');

      expect(exit).toHaveBeenCalledWith(0);
      expect(fs.existsSync(sharedServerFiles('spec').recordFile)).toBe(false);
      expect(fs.existsSync(sharedServerFiles('spec').socketPath)).toBe(false);
      servers.pop();
    });
  });

  it('is not idle while a request is in flight, and exits idle although identity challenges keep coming', async () => {
    const record = await serve('http', { idleTimeoutMs: 400 });
    const { token } = deriveSharedServerKeys(record.secret);
    const session = await initialized(record, token);
    const call = post(record, record.path, session, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'slow', arguments: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(exit).not.toHaveBeenCalled();
    expect((await call).body).toContain('finished');

    const challenge = () => post(record, SHARED_IDENTIFY_PATH, {}, { nonce: createSharedServerNonce() });
    const challenging = setInterval(() => void challenge().catch(() => undefined), 100);
    try {
      await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');
    } finally {
      clearInterval(challenging);
    }
    servers.pop();
  });

  it('exits idle while a public page answers a request, and waits for it when it exits', async () => {
    const record = await serve('http', { idleTimeoutMs: 300 }, { config: routesConfig });
    const pending = get(record, '/slow-public');

    await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');
    expect(finishedRoutes).toEqual(['/slow-public']);
    expect((await pending).body).toContain('the public page');
    servers.pop();
  });

  describe.each([
    ['an http.routes handler', '/slow-plain', '"plain":true'],
    ['an @HttpRoute', '/slow-page', 'the page'],
  ])('while %s answers a request', (_, routePath, answered) => {
    it('is not idle, and exits idle once it answered', async () => {
      const record = await serve('http', { idleTimeoutMs: 300 }, { config: routesConfig });
      const pending = get(record, routePath);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(fs.existsSync(sharedServerFiles('spec').recordFile)).toBe(true);

      const answer = await pending;
      expect(answer.status).toBe(200);
      expect(answer.body).toContain(answered);
      await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');
      servers.pop();
    });

    /** Hold the slow handlers until the returned function releases them. */
    function holdRoutes(): () => void {
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      routeHold = () => released;
      return release;
    }

    /** Start closing the last server, and tell when the close settled. */
    function startClosing(): { closed: Promise<void>; settled: () => boolean } {
      let settled = false;
      const closed = (servers.pop() as SharedServerHandle).close().finally(() => (settled = true));
      return { closed, settled: () => settled };
    }

    it('lets it finish when stopped, and refuses a new one as exiting', async () => {
      const release = holdRoutes();
      const record = await serve('http', {}, { config: routesConfig });
      const pending = get(record, routePath);
      await waitUntil(() => startedRoutes.includes(routePath), 'the handler to start');

      const closing = startClosing();
      const refused = await get(record, routePath);
      expect(refused.status).toBe(503);
      expect(closing.settled()).toBe(false);
      release();
      const answer = await pending;
      await closing.closed;

      expect({ status: answer.status, answered: answer.body.includes(answered) }).toEqual({
        status: 200,
        answered: true,
      });
    });

    it('waits when stopped for the handler of a request whose client went away', async () => {
      const release = holdRoutes();
      const record = await serve('http', {}, { config: routesConfig });
      const headers = { authorization: `Bearer ${deriveSharedServerKeys(record.secret).token}` };
      const request = http.get({ host: '127.0.0.1', port: record.port, path: routePath, headers, agent: false });
      request.on('error', () => undefined);
      await waitUntil(() => startedRoutes.includes(routePath), 'the handler to start');
      const gone = new Promise((resolve) => request.once('close', resolve));
      request.destroy();
      await gone;

      const closing = startClosing();
      expect((await get(record, routePath)).status).toBe(503);
      expect(closing.settled()).toBe(false);
      expect(finishedRoutes).toEqual([]);
      release();
      await closing.closed;

      expect(finishedRoutes).toEqual([routePath]);
    });
  });

  it('is not idle while a session holds its notification stream, and is once the session closed it', async () => {
    const record = await serve('http', { idleTimeoutMs: 400 });
    const { token } = deriveSharedServerKeys(record.secret);
    const stream = await openStream(record, record.path, await initialized(record, token));
    expect(stream.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(exit).not.toHaveBeenCalled();

    stream.close();
    await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');
    expect(exit).toHaveBeenCalledWith(0);
    servers.pop();
  });

  it('cuts off the notification streams its sessions hold when it exits, and does not wait for them', async () => {
    const record = await serve('http');
    const { token } = deriveSharedServerKeys(record.secret);
    const stream = await openStream(record, record.path, await initialized(record, token));
    const drainedAt = Date.now();

    const drained = await post(record, SHARED_DRAIN_PATH, { authorization: `Bearer ${token}` }, { version: '2.0.0' });
    expect(drained.status).toBe(202);
    await stream.closed;
    await waitUntil(() => exit.mock.calls.length > 0, 'the server to exit');

    expect(exit).toHaveBeenCalledWith(0);
    expect(Date.now() - drainedAt).toBeLessThan(3_000);
    servers.pop();
  });

  it('is not kept running by requests that lack its token', async () => {
    const record = await serve('http', { idleTimeoutMs: 400 });
    const started = Date.now();
    const knocking = setInterval(() => void post(record, record.path, {}, initialize).catch(() => undefined), 50);
    try {
      await waitUntil(() => exit.mock.calls.length > 0, 'the idle server to exit');
    } finally {
      clearInterval(knocking);
    }
    expect(Date.now() - started).toBeLessThan(3_000);
    servers.pop();
  });

  it('refuses new requests, removes its record and shuts down when it is stopped, without exiting itself', async () => {
    const record = await serve('unix');
    await (servers.pop() as SharedServerHandle).close();

    expect(fs.existsSync(sharedServerFiles('spec').recordFile)).toBe(false);
    expect(fs.existsSync(sharedServerFiles('spec').socketPath)).toBe(false);
    expect(record.pid).toBe(process.pid);
    expect(exit).not.toHaveBeenCalled();
  });
});
