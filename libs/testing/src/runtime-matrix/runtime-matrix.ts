/**
 * @file runtime-matrix.ts
 * @description Run one MCP test suite against a server on several runtimes: in process, over stdio, on the Node
 * HTTP server and on Cloudflare Workers (`wrangler dev`).
 *
 * @example
 * ```typescript
 * import { describeRuntimes } from '@frontmcp/testing';
 *
 * describeRuntimes(['in-process', 'stdio', 'http', 'workers'], {
 *   path: '/mcp',
 *   inProcess: { server: serverConfig },
 *   stdio: { command: 'npx', args: ['tsx', 'src/main.ts'] },
 *   http: { command: 'npx tsx src/main.ts' },
 *   workers: { cwd: 'dist-worker-project' },
 * }, (runtime) => {
 *   it('lists the tools', async () => {
 *     const { tools } = await runtime.client.listTools();
 *     expect(tools.map((tool) => tool.name)).toContain('echo');
 *   });
 * });
 * ```
 */

import { Client, StdioClientTransport, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import type { FrontMcpConfigInput } from '@frontmcp/sdk';

import { TestServer } from '../server/test-server';

/** Where the server under test runs. */
export type TestRuntime = 'in-process' | 'stdio' | 'http' | 'workers';

/** A `@FrontMcp` config, or the class `@FrontMcp` decorates. */
export type RuntimeServer = FrontMcpConfigInput | (abstract new (...args: never[]) => unknown);

export interface RuntimeMatrixOptions {
  /** Path the server serves MCP at, for the in-process, HTTP and Workers runtimes. @default '/' */
  path?: string;
  /** Builds the server in this process and serves it through its fetch handler, with no port. */
  inProcess?: { server: RuntimeServer };
  /** Spawns the server as a child process that serves MCP over stdin and stdout (`FRONTMCP_STDIO=1` is set). */
  stdio?: { command: string; args?: string[]; cwd?: string; env?: Record<string, string> };
  /**
   * Starts the Node HTTP server with `command`, which listens on `PORT`, or connects to a server already at `url`.
   */
  http?: { command?: string; url?: string; cwd?: string; env?: Record<string, string> };
  /**
   * Runs the built Worker under `wrangler dev` in `cwd`, the directory that holds its `wrangler.toml`. Build it first,
   * for example with `frontmcp build --target cloudflare` in a Jest `globalSetup`.
   */
  workers?: { cwd: string; command?: string; env?: Record<string, string> };
  /** Milliseconds a runtime may take to start. @default 120000 */
  startupTimeout?: number;
  /**
   * The client {@link describeRuntimes} connects before each runtime's tests, as `runtime.client`: anonymous by
   * default; connect options, or a function of the runtime that returns them, for a server that requires a token;
   * `false` for none, so the tests connect with `runtime.connect()` themselves.
   */
  client?:
    | RuntimeConnectOptions
    | false
    | ((runtime: TestRuntime) => RuntimeConnectOptions | false | Promise<RuntimeConnectOptions | false>);
}

export interface RuntimeConnectOptions {
  /**
   * Bearer token the client sends, on the in-process, HTTP and Workers runtimes. Stdio has no request headers;
   * a stdio caller's identity from its environment arrives with #1625, so stdio refuses a token.
   */
  token?: string;
  /** Client name and version sent in `initialize`. */
  clientInfo?: { name: string; version: string };
}

/** A started runtime, for any test runner: connect clients to it, then stop it. */
export interface StartedRuntime {
  runtime: TestRuntime;
  /** The MCP endpoint, for the runtimes reached over HTTP. */
  url?: string;
  /** Connects a new MCP client; each stdio client spawns its own server process. */
  connect(options?: RuntimeConnectOptions): Promise<Client>;
  /** Closes every client it connected and stops the server. */
  stop(): Promise<void>;
}

/** What a suite defined with {@link describeRuntimes} reads while its tests run. */
export interface RuntimeContext {
  readonly runtime: TestRuntime;
  /** The client connected before the tests, as `options.client` says (without a token by default). */
  readonly client: Client;
  /** The MCP endpoint, for the runtimes reached over HTTP. */
  readonly url: string | undefined;
  /** Connects another client, closed with the runtime. */
  connect(options?: RuntimeConnectOptions): Promise<Client>;
}

/** A runtime failed to start; the message names it. */
export class RuntimeStartError extends Error {
  constructor(
    readonly runtime: TestRuntime,
    cause: unknown,
  ) {
    super(`[runtime: ${runtime}] failed to start: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = 'RuntimeStartError';
  }
}

const DEFAULT_CLIENT_INFO = { name: 'frontmcp-runtime-matrix', version: '1.0.0' };
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const HEALTH_CHECK_PATH = '/healthz';
const PORT_VARIABLE = process.platform === 'win32' ? '%PORT%' : '$PORT';

function endpointOf(baseUrl: string, path = '/'): string {
  return new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
}

function headersOf(token: string | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

type ClientTransport = Parameters<Client['connect']>[0];

async function connectClient(transport: ClientTransport, options: RuntimeConnectOptions): Promise<Client> {
  const client = new Client(options.clientInfo ?? DEFAULT_CLIENT_INFO, { capabilities: {} });
  await client.connect(transport);
  return client;
}

/**
 * Tracks the clients a runtime connects, so `stop()` closes them all, including one still connecting when `stop()`
 * starts: it is closed once connected, and its `connect()` rejects.
 */
function clientTracker(runtime: TestRuntime) {
  const clients: Client[] = [];
  const connecting = new Set<Promise<Client>>();
  let stopped = false;
  return {
    track: async (connection: Promise<Client>): Promise<Client> => {
      connecting.add(connection);
      try {
        const client = await connection;
        if (stopped) {
          await client.close();
          throw new Error(`[runtime: ${runtime}] the runtime stopped while the client was connecting`);
        }
        clients.push(client);
        return client;
      } finally {
        connecting.delete(connection);
      }
    },
    closeAll: async () => {
      stopped = true;
      await Promise.allSettled([...connecting]);
      await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    },
  };
}

function httpRuntime(runtime: TestRuntime, url: string, stopServer: () => Promise<void>): StartedRuntime {
  const clients = clientTracker(runtime);
  return {
    runtime,
    url,
    connect: (options = {}) =>
      clients.track(
        connectClient(
          new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headersOf(options.token) } }),
          options,
        ),
      ),
    stop: async () => {
      await clients.closeAll();
      await stopServer();
    },
  };
}

async function resolveServerConfig(server: RuntimeServer): Promise<FrontMcpConfigInput> {
  if (typeof server !== 'function') return server;
  const { getDecoratorConfig } = await import('@frontmcp/sdk');
  const config = getDecoratorConfig(server);
  if (!config) throw new Error('inProcess.server is a class without @FrontMcp');
  return config as FrontMcpConfigInput;
}

async function startInProcess(options: RuntimeMatrixOptions): Promise<StartedRuntime> {
  const { FrontMcpInstance, createServerFetchHandler } = await import('@frontmcp/sdk');
  type Scope = Parameters<typeof createServerFetchHandler>[0];
  const config = await resolveServerConfig(requireOptions(options, 'inProcess').server);
  const instance = await FrontMcpInstance.createForGraph(config);
  const scope = instance.getPrimaryScope();
  if (!scope) throw new Error('the server config produced no scope');
  await instance.emitProvidersReady();
  // Every scope at its full path, as the Node server and a Worker serve them (splitByApp, standalone apps)
  const handler = createServerFetchHandler(scope as Scope, instance.getScopes() as Scope[]);
  const url = endpointOf('http://in-process.frontmcp.test', options.path);
  const clients = clientTracker('in-process');
  const fetchInProcess = (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init));
  return {
    runtime: 'in-process',
    url,
    connect: (connectOptions = {}) =>
      clients.track(
        connectClient(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: headersOf(connectOptions.token) },
            fetch: fetchInProcess,
          }),
          connectOptions,
        ),
      ),
    stop: async () => {
      await clients.closeAll();
      await instance.shutdown();
    },
  };
}

function startStdio(options: RuntimeMatrixOptions): StartedRuntime {
  const stdio = requireOptions(options, 'stdio');
  const clients = clientTracker('stdio');
  const env = { ...stringEnv(process.env), ...stdio.env, FRONTMCP_STDIO: '1' };
  return {
    runtime: 'stdio',
    connect: async (connectOptions = {}) => {
      if (connectOptions.token) {
        throw new Error(
          '[runtime: stdio] a stdio server takes no bearer token; its caller identity from the environment arrives with ' +
            'agentfront/frontmcp#1625. Skip token tests on stdio for now.',
        );
      }
      const transport = new StdioClientTransport({ command: stdio.command, args: stdio.args, cwd: stdio.cwd, env });
      return clients.track(connectClient(transport, connectOptions));
    },
    stop: () => clients.closeAll(),
  };
}

async function startHttp(options: RuntimeMatrixOptions): Promise<StartedRuntime> {
  const http = requireOptions(options, 'http');
  if (http.url) return httpRuntime('http', endpointOf(http.url, options.path), async () => undefined);
  if (!http.command) throw new Error('http needs a command or a url');
  const server = await TestServer.start({
    command: http.command,
    cwd: http.cwd,
    env: http.env,
    healthCheckPath: HEALTH_CHECK_PATH,
    startupTimeout: options.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS,
  });
  return httpRuntime('http', endpointOf(server.info.baseUrl, options.path), () => server.stop());
}

/** The `wrangler dev` command line, listening on the port the runtime reserved. */
export function wranglerDevCommand(command?: string): string {
  return command ?? `npx wrangler dev --port ${PORT_VARIABLE} --ip 127.0.0.1`;
}

async function startWorkers(options: RuntimeMatrixOptions): Promise<StartedRuntime> {
  const workers = requireOptions(options, 'workers');
  const server = await TestServer.start({
    command: wranglerDevCommand(workers.command),
    cwd: workers.cwd,
    env: { WRANGLER_SEND_METRICS: 'false', ...workers.env },
    healthCheckPath: HEALTH_CHECK_PATH,
    startupTimeout: options.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS,
  });
  return httpRuntime('workers', endpointOf(server.info.baseUrl.replace('localhost', '127.0.0.1'), options.path), () =>
    server.stop(),
  );
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

const OPTION_OF: Record<TestRuntime, keyof RuntimeMatrixOptions> = {
  'in-process': 'inProcess',
  stdio: 'stdio',
  http: 'http',
  workers: 'workers',
};

function requireOptions<Key extends 'inProcess' | 'stdio' | 'http' | 'workers'>(
  options: RuntimeMatrixOptions,
  key: Key,
): NonNullable<RuntimeMatrixOptions[Key]> {
  const value = options[key];
  if (!value) throw new Error(`the runtime matrix options have no \`${key}\``);
  return value as NonNullable<RuntimeMatrixOptions[Key]>;
}

/** Starts the server on `runtime`. A failure is a {@link RuntimeStartError} that names the runtime. */
export async function startRuntime(runtime: TestRuntime, options: RuntimeMatrixOptions): Promise<StartedRuntime> {
  try {
    switch (runtime) {
      case 'in-process':
        return await startInProcess(options);
      case 'stdio':
        return startStdio(options);
      case 'http':
        return await startHttp(options);
      case 'workers':
        return await startWorkers(options);
      default:
        throw new Error(`unknown runtime "${String(runtime)}"`);
    }
  } catch (error) {
    throw new RuntimeStartError(runtime, error);
  }
}

interface JestApi {
  describe: jest.Describe;
  beforeAll: jest.Lifecycle;
  afterAll: jest.Lifecycle;
}

function jestApi(): JestApi {
  try {
    return require('@jest/globals') as JestApi;
  } catch (error) {
    throw new Error(
      'describeRuntimes() can only be called inside a Jest test file; use startRuntime() with another runner: ' +
        (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }
}

/**
 * Defines the suite once per runtime, under a `describe` named `runtime: <name>`, so a failing test names its
 * runtime. Each runtime starts before its tests and stops after them.
 *
 * @throws when a listed runtime has no options
 */
export function describeRuntimes(
  runtimes: readonly TestRuntime[],
  options: RuntimeMatrixOptions,
  define: (runtime: RuntimeContext) => void,
): void {
  const missing = runtimes.filter((runtime) => !options[OPTION_OF[runtime]]);
  if (missing.length > 0) {
    throw new Error(
      `describeRuntimes: no options for ${missing.map((runtime) => `"${runtime}" (${OPTION_OF[runtime]})`).join(', ')}`,
    );
  }
  const { describe, beforeAll, afterAll } = jestApi();
  const startupTimeout = options.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;

  for (const runtime of runtimes) {
    describe(`runtime: ${runtime}`, () => {
      let started: StartedRuntime | undefined;
      let client: Client | undefined;
      const context: RuntimeContext = {
        runtime,
        get client() {
          if (client) return client;
          throw new Error(
            started
              ? `[runtime: ${runtime}] no client was connected before the tests (options.client is false); use runtime.connect()`
              : `[runtime: ${runtime}] the runtime has not started`,
          );
        },
        get url() {
          return started?.url;
        },
        connect: (connectOptions) => {
          if (!started) throw new Error(`[runtime: ${runtime}] the runtime has not started`);
          return started.connect(connectOptions);
        },
      };

      beforeAll(async () => {
        started = await startRuntime(runtime, options);
        try {
          const clientOptions = typeof options.client === 'function' ? await options.client(runtime) : options.client;
          if (clientOptions !== false) client = await started.connect(clientOptions ?? {});
        } catch (error) {
          throw new RuntimeStartError(runtime, error);
        }
      }, startupTimeout + 30_000);
      afterAll(() => started?.stop(), 60_000);

      define(context);
    });
  }
}
