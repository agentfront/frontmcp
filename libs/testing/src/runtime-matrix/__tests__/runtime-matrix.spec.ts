import 'reflect-metadata';

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

import { TestTokenFactory } from '@frontmcp/auth/testing';
import { App, FrontMcp, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

import {
  describeRuntimes,
  RuntimeStartError,
  startRuntime,
  wranglerDevCommand,
  type StartedRuntime,
} from '../runtime-matrix';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: 'pong' }] };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

@Tool({ name: 'charge', inputSchema: {} })
class ChargeTool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: 'charged' }] };
  }
}

@App({ id: 'billing', name: 'Billing', tools: [ChargeTool] })
class BillingApp {}

const serverConfig = {
  info: { name: 'runtime-matrix', version: '1.0.0' },
  apps: [DeskApp],
  http: { entryPath: '/mcp' },
  logging: { level: LogLevel.Off },
};

const STDIO_FIXTURE = path.join(__dirname, 'fixtures', 'stdio-echo-server.js');

function textOf(result: unknown): string | undefined {
  return (result as { content?: Array<{ text?: string }> }).content?.[0]?.text;
}

describe('startRuntime', () => {
  const started: StartedRuntime[] = [];

  afterEach(async () => {
    await Promise.all(started.splice(0).map((runtime) => runtime.stop()));
  });

  it('serves the server in process through its fetch handler, at the configured path', async () => {
    const runtime = await startRuntime('in-process', { path: '/mcp', inProcess: { server: serverConfig } });
    started.push(runtime);
    const client = await runtime.connect();

    expect(runtime.url).toBe('http://in-process.frontmcp.test/mcp');
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['ping']);
    expect(textOf(await client.callTool({ name: 'ping', arguments: {} }))).toBe('pong');
  });

  it('reaches each app of a splitByApp server at its own path, as the Node server serves it', async () => {
    const runtime = await startRuntime('in-process', {
      path: '/mcp/desk',
      inProcess: { server: { ...serverConfig, apps: [DeskApp, BillingApp], splitByApp: true } },
    });
    started.push(runtime);
    const client = await runtime.connect();

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['ping']);
  });

  it('closes a client that finishes connecting after stop() began', async () => {
    const runtime = await startRuntime('stdio', { stdio: { command: process.execPath, args: [STDIO_FIXTURE] } });
    const connecting = runtime.connect();

    await runtime.stop();

    await expect(connecting).rejects.toThrow('[runtime: stdio] the runtime stopped while the client was connecting');
  });

  it('reads the config of a decorated class', async () => {
    @FrontMcp({ ...serverConfig, serve: false })
    class DecoratedServer {}
    const runtime = await startRuntime('in-process', { path: '/mcp', inProcess: { server: DecoratedServer } });
    started.push(runtime);

    expect((await (await runtime.connect()).listTools()).tools).toHaveLength(1);
  });

  it('runs the in-process server through the same auth flow as HTTP: a token is checked, none is refused', async () => {
    const tokens = new TestTokenFactory();
    const runtime = await startRuntime('in-process', {
      path: '/mcp',
      inProcess: {
        server: {
          ...serverConfig,
          auth: {
            mode: 'transparent',
            provider: tokens.getIssuer(),
            providerConfig: { jwks: await tokens.getPublicJwks() },
            expectedAudience: tokens.getAudience(),
          },
        },
      },
    });
    started.push(runtime);

    await expect(runtime.connect()).rejects.toThrow(/401|Unauthorized/i);
    const client = await runtime.connect({ token: await tokens.createUserToken('desk-user') });
    expect(textOf(await client.callTool({ name: 'ping', arguments: {} }))).toBe('pong');
  });

  it('connects to a Node HTTP server at a url and sends the bearer token', async () => {
    const seenHeaders: IncomingHttpHeaders[] = [];
    const listener = await FrontMcpInstance.createRequestListener(serverConfig);
    const httpServer: Server = createServer((request, response) => {
      seenHeaders.push(request.headers);
      void listener(request, response);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = httpServer.address() as AddressInfo;
      const runtime = await startRuntime('http', { path: '/mcp', http: { url: `http://127.0.0.1:${port}` } });
      started.push(runtime);

      const client = await runtime.connect({ token: 'desk-token' });

      expect(textOf(await client.callTool({ name: 'ping', arguments: {} }))).toBe('pong');
      expect(seenHeaders.some((headers) => headers.authorization === 'Bearer desk-token')).toBe(true);
    } finally {
      await Promise.all(started.splice(0).map((runtime) => runtime.stop()));
      await new Promise((resolve) => httpServer.close(resolve));
      await (listener as { close?: () => Promise<void> }).close?.();
    }
  });

  it('spawns a stdio server with FRONTMCP_STDIO set', async () => {
    const runtime = await startRuntime('stdio', { stdio: { command: process.execPath, args: [STDIO_FIXTURE] } });
    started.push(runtime);
    const client = await runtime.connect();

    expect(textOf(await client.callTool({ name: 'stdio-flag', arguments: {} }))).toBe('FRONTMCP_STDIO=1');
  });

  it('gives a stdio server the token as FRONTMCP_STDIO_TOKEN', async () => {
    const runtime = await startRuntime('stdio', { stdio: { command: process.execPath, args: [STDIO_FIXTURE] } });
    started.push(runtime);
    const client = await runtime.connect({ token: 'desk-token' });

    expect(textOf(await client.callTool({ name: 'stdio-token', arguments: {} }))).toBe(
      'FRONTMCP_STDIO_TOKEN=desk-token',
    );
  });

  it('names the runtime that failed to start', async () => {
    const failure = startRuntime('http', { http: {} });

    await expect(failure).rejects.toBeInstanceOf(RuntimeStartError);
    await expect(failure).rejects.toThrow('[runtime: http] failed to start: http needs a command or a url');
  });
});

describe('wranglerDevCommand', () => {
  it('runs wrangler dev on the reserved port, unless a command is given', () => {
    const port = process.platform === 'win32' ? '%PORT%' : '$PORT';
    expect(wranglerDevCommand()).toBe(`npx wrangler dev --port ${port} --ip 127.0.0.1`);
    expect(wranglerDevCommand('yarn wrangler dev')).toBe('yarn wrangler dev');
  });
});

describe('describeRuntimes', () => {
  it('refuses a runtime it has no options for', () => {
    expect(() =>
      describeRuntimes(['in-process', 'workers'], { inProcess: { server: serverConfig } }, () => undefined),
    ).toThrow('describeRuntimes: no options for "workers" (workers)');
  });
});

describeRuntimes(
  ['in-process', 'stdio'],
  {
    path: '/mcp',
    inProcess: { server: serverConfig },
    stdio: { command: process.execPath, args: [STDIO_FIXTURE] },
  },
  (runtime) => {
    it('connects a client before the tests run', async () => {
      expect(['in-process', 'stdio']).toContain(runtime.runtime);
      expect((await runtime.client.listTools()).tools.length).toBeGreaterThan(0);
    });
  },
);

const signedTokens = new TestTokenFactory();

describeRuntimes(
  ['in-process'],
  {
    path: '/mcp',
    inProcess: {
      server: {
        ...serverConfig,
        auth: {
          mode: 'transparent',
          provider: signedTokens.getIssuer(),
          providerConfig: { jwks: { keys: [] } },
          expectedAudience: signedTokens.getAudience(),
        },
      },
    },
    client: false,
  },
  (runtime) => {
    it('starts a server that requires a token without connecting an anonymous client', () => {
      expect(() => runtime.client).toThrow('no client was connected before the tests (options.client is false)');
    });

    it('lets the tests connect themselves', async () => {
      await expect(runtime.connect()).rejects.toThrow(/401|Unauthorized/i);
    });
  },
);

describe('describeRuntimes with a token for the client it connects first', () => {
  const tokens = new TestTokenFactory();
  let jwks: Awaited<ReturnType<TestTokenFactory['getPublicJwks']>>;
  const client = jest.fn(async () => ({ token: await tokens.createUserToken('desk-user') }));

  beforeAll(async () => {
    jwks = await tokens.getPublicJwks();
  });

  describeRuntimes(
    ['in-process'],
    {
      path: '/mcp',
      inProcess: {
        get server() {
          return {
            ...serverConfig,
            auth: {
              mode: 'transparent' as const,
              provider: tokens.getIssuer(),
              providerConfig: { jwks },
              expectedAudience: tokens.getAudience(),
            },
          };
        },
      },
      client,
    },
    (runtime) => {
      it('connects with the token the function returns for the runtime', async () => {
        expect(client).toHaveBeenCalledWith('in-process');
        expect(textOf(await runtime.client.callTool({ name: 'ping', arguments: {} }))).toBe('pong');
      });
    },
  );
});
