/** A server that a tool of another server starts: it answers later, and the tool goes on in its own request. */
import 'reflect-metadata';

import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getRunningTool } from '../../context/running-tool';
import { type DirectMcpServer } from '../../direct/direct.types';
import { bootEmbeddedServer } from '../../shared/shared-embedded';
import { unixSocketFetch } from '../../shared/unix-socket-fetch';
import { FrontMcpInstance } from '../front-mcp';

// Starting a server here does not make the test process exit on a signal
jest.mock('../shutdown-signals', () => ({ exitOnShutdownSignals: () => () => undefined }));

const storage = new FrontMcpContextStorage();
const whatRuns = () => ({ caller: storage.getStore()?.authInfo.user?.sub, tool: getRunningTool()?.name });

@App({ id: 'inner', name: 'Inner' })
class InnerApp {}

let directory: string;

const innerConfig = (http: Record<string, unknown> = {}) =>
  ({
    info: { name: 'inner', version: '1.0.0' },
    apps: [InnerApp],
    auth: { mode: 'public' },
    logging: { level: LogLevel.Off },
    http: { ...http, routes: [{ method: 'GET', path: '/plain', handler: (_request, res) => res.json({ ok: true }) }] },
  }) satisfies FrontMcpConfigInput;

/** A server that listens. */
interface Listening {
  /** Asks its route. */
  ask: () => Promise<Response>;
  close: () => Promise<unknown>;
}

const askSocket = (socketPath: string) => () => unixSocketFetch(socketPath)('http://localhost/plain');

const starters: Record<string, () => Promise<Listening>> = {
  'bootstrap()': async () => {
    const socketPath = path.join(directory, 'a.sock');
    const instance = await FrontMcpInstance.bootstrap(innerConfig({ socketPath }));
    return { ask: askSocket(socketPath), close: async () => instance?.shutdown() };
  },
  'runUnixSocket()': async () => {
    const socketPath = path.join(directory, 'b.sock');
    const { close } = await FrontMcpInstance.runUnixSocket({ ...innerConfig(), socketPath });
    return { ask: askSocket(socketPath), close };
  },
  "a shared session's own server": async () => {
    const options = { key: 'inner', transport: 'http' } as const;
    const booted = await bootEmbeddedServer(innerConfig(), options, (config) => new FrontMcpInstance(config));
    const { url, headers, fetch: send, close } = await booted.start();
    return { ask: () => send(new URL('/plain', url), { headers }), close };
  },
  'createRequestListener()': async () => {
    const socketPath = path.join(directory, 'd.sock');
    const listener = await FrontMcpInstance.createRequestListener(innerConfig());
    const node = createServer(listener);
    await new Promise<void>((resolve) => node.listen(socketPath, resolve));
    const close = async () => {
      try {
        await new Promise((resolve) => node.close(resolve));
      } finally {
        await listener.close();
      }
    };
    return { ask: askSocket(socketPath), close };
  },
};

let start: () => Promise<Listening>;
let listening: Listening | undefined;

@Tool({ name: 'start_server', inputSchema: {} })
class StartServerTool extends ToolContext {
  async execute() {
    listening = await start();
    return whatRuns();
  }
}

@App({ id: 'outer', name: 'Outer', tools: [StartServerTool] })
class OuterApp {}

describe('a server that a tool of another one starts', () => {
  let outer: DirectMcpServer;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'start-'));
    outer = await FrontMcpInstance.createDirect({
      info: { name: 'outer', version: '1.0.0' },
      apps: [OuterApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await listening?.close();
    listening = undefined;
  });

  afterAll(async () => {
    await outer.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it.each(Object.keys(starters))('is started by %s, and answers', async (how) => {
    start = starters[how];

    const { structuredContent } = await outer.callTool('start_server', {}, { authContext: { user: { sub: 'ada' } } });
    const answer = await listening?.ask();

    expect(structuredContent).toEqual({ caller: 'ada', tool: 'start_server' });
    expect([answer?.status, await answer?.json()]).toEqual([200, { ok: true }]);
  });
});
