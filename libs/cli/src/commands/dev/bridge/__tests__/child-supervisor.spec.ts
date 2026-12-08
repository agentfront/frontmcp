/**
 * Child supervisor of the dev bridge (#679).
 *
 * - `--serve` spawned the entry through `npx tsx`, so the IPC channel stopped
 *   at npm and the server exited 0 during boot. The entry now runs as
 *   `node --import <tsx loader>`.
 * - The ready sentinel carries the port and MCP path the server really serves.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import type { BridgeLogger } from '@frontmcp/utils';

import {
  createChildSupervisor,
  parseReadySentinel,
  READY_SENTINEL,
  resolveChildCommand,
  resolveProjectTsxLoader,
  sdkPredatesReadySentinel,
  type ChildReadyInfo,
} from '../child-supervisor';

function silentLog(): BridgeLogger {
  return {
    path: undefined,
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    reloadEvent: jest.fn(),
    close: async () => undefined,
  };
}

describe('parseReadySentinel', () => {
  it('ignores lines without the sentinel', () => {
    expect(parseReadySentinel('listening on 3000')).toBeUndefined();
  });

  it('accepts the bare sentinel of older SDKs', () => {
    expect(parseReadySentinel(READY_SENTINEL)).toEqual({});
  });

  it('reads the port and path the server reports', () => {
    expect(parseReadySentinel(`${READY_SENTINEL} {"port":3155,"path":"/decorated"}`)).toEqual({
      port: 3155,
      path: '/decorated',
    });
    expect(parseReadySentinel(`${READY_SENTINEL} {"path":""}`)).toEqual({ path: '/' });
  });

  // #728 — `@FrontMcp({ http: { socketPath } })` reports the socket instead of a port
  it('reads the Unix socket a server reports instead of a port', () => {
    expect(parseReadySentinel(`${READY_SENTINEL} {"socketPath":"/tmp/mcp.sock","path":"/mcp"}`)).toEqual({
      socketPath: '/tmp/mcp.sock',
      path: '/mcp',
    });
  });

  it('drops malformed payloads and values', () => {
    expect(parseReadySentinel(`${READY_SENTINEL} {nope`)).toEqual({});
    expect(parseReadySentinel(`${READY_SENTINEL} {"port":-1,"path":7}`)).toEqual({});
  });
});

describe('resolveChildCommand', () => {
  const loader = 'file:///proj/node_modules/tsx/dist/loader.mjs';

  it('runs a TypeScript entry with the tsx loader in the server process itself', () => {
    expect(resolveChildCommand('/proj/src/main.ts', 'pipe', () => loader)).toEqual({
      label: 'node',
      command: process.execPath,
      args: ['--conditions', 'node', '--import', loader, '/proj/src/main.ts'],
    });
  });

  it('runs a JavaScript entry with plain node', () => {
    expect(resolveChildCommand('/proj/dist/main.js', 'http', () => undefined)).toEqual({
      label: 'node',
      command: process.execPath,
      args: ['--conditions', 'node', '/proj/dist/main.js'],
    });
  });

  it('falls back to npx tsx in HTTP mode when the project has no tsx', () => {
    expect(resolveChildCommand('/proj/src/main.ts', 'http', () => undefined, { platform: 'linux' })).toEqual({
      label: 'npx',
      command: 'npx',
      args: ['-y', 'tsx', '--conditions', 'node', '/proj/src/main.ts'],
    });
  });

  // #731 — a shell-less spawn of `npx.cmd` throws EINVAL on Windows.
  it("falls back to npm's npx-cli.js under node on Windows", () => {
    const npxCli = 'C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js';
    expect(
      resolveChildCommand('C:\\proj\\src\\main.ts', 'http', () => undefined, {
        platform: 'win32',
        execPath: 'C:\\nodejs\\node.exe',
        env: {},
        isFile: (file) => file === npxCli,
      }),
    ).toEqual({
      label: 'npx',
      command: 'C:\\nodejs\\node.exe',
      args: [npxCli, '-y', 'tsx', '--conditions', 'node', 'C:\\proj\\src\\main.ts'],
    });
  });

  it('refuses --serve without tsx: the IPC channel cannot cross npx', () => {
    expect(() => resolveChildCommand('/proj/src/main.ts', 'pipe', () => undefined)).toThrow(/npm i -D tsx/);
  });
});

describe('resolveProjectTsxLoader', () => {
  it('resolves tsx as a file: URL', () => {
    expect(resolveProjectTsxLoader(process.cwd())).toMatch(/^file:.*tsx/);
  });
});

describe('sdkPredatesReadySentinel', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-sdk-version-'));
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  function installSdk(version: string): void {
    const sdkDir = path.join(project, 'node_modules', '@frontmcp', 'sdk');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(
      path.join(sdkDir, 'package.json'),
      JSON.stringify({ name: '@frontmcp/sdk', version, exports: { './package.json': './package.json' } }),
    );
  }

  it.each([
    ['1.2.9', true],
    ['0.12.0', true],
    ['1.3.0', false],
    ['1.12.2', false],
    ['2.0.0-rc.1', false],
  ])('for an SDK at %s is %p', (version, predates) => {
    installSdk(version);

    expect(sdkPredatesReadySentinel(project)).toBe(predates);
  });

  it('takes an SDK it cannot find to write the sentinel', () => {
    expect(sdkPredatesReadySentinel(project)).toBe(false);
  });
});

describe('createChildSupervisor (real child processes)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-supervisor-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('HTTP mode: ready on the sentinel, with the port and path the child reports', async () => {
    const entry = path.join(dir, 'server.js');
    fs.writeFileSync(
      entry,
      `process.stderr.write('${READY_SENTINEL} ' + JSON.stringify({ port: Number(process.env.PORT) + 1, path: '/mcp' }) + '\\n');
setInterval(() => {}, 1000);\n`,
    );
    const ready: ChildReadyInfo[] = [];
    const supervisor = createChildSupervisor({
      mode: 'http',
      entry,
      log: silentLog(),
      port: 40123,
      env: { ...process.env },
      onReady: (_child, info) => void ready.push(info),
      onExit: jest.fn(),
    });
    try {
      await supervisor.start();
      expect(ready).toEqual([{ port: 40124, path: '/mcp' }]);
    } finally {
      await supervisor.stop();
    }
    expect(supervisor.current()).toBeUndefined();
  }, 20_000);

  // #1298 — another process on the port is not taken for the server.
  describe('HTTP mode with another process on the port', () => {
    let squatter: net.Server;
    let squattedPort: number;

    beforeEach(async () => {
      squatter = net.createServer((socket) => socket.end());
      await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
      squattedPort = (squatter.address() as net.AddressInfo).port;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    });

    function silentChild(): string {
      const entry = path.join(dir, 'server.js');
      fs.writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
      return entry;
    }

    it('waits for the sentinel instead of taking a connection to the port as ready', async () => {
      const onReady = jest.fn();
      const supervisor = createChildSupervisor({
        mode: 'http',
        entry: silentChild(),
        log: silentLog(),
        port: squattedPort,
        env: { ...process.env },
        readyTimeoutMs: 3_000,
        onReady,
        onExit: jest.fn(),
      });

      await expect(supervisor.start()).rejects.toThrow('child did not become ready within 3000ms');
      expect(onReady).not.toHaveBeenCalled();
    }, 20_000);

    it('takes a connection to the port as ready for an SDK that predates the sentinel', async () => {
      const ready: ChildReadyInfo[] = [];
      const supervisor = createChildSupervisor({
        mode: 'http',
        entry: silentChild(),
        log: silentLog(),
        port: squattedPort,
        acceptPortProbe: true,
        env: { ...process.env },
        onReady: (_child, info) => void ready.push(info),
        onExit: jest.fn(),
      });
      try {
        await supervisor.start();
        expect(ready).toEqual([{}]);
      } finally {
        await supervisor.stop();
      }
    }, 20_000);
  });

  it('pipe mode: the server process itself owns the IPC channel', async () => {
    const entry = path.join(dir, 'server.js');
    fs.writeFileSync(
      entry,
      `if (process.env.FRONTMCP_DEV_STDIO_FD !== '3' || process.env.FRONTMCP_STDIO !== '1') process.exit(3);
process.send({ __frontmcp: 'ready' });
process.on('message', (m) => process.send({ jsonrpc: '2.0', id: m.id, result: 'pong' }));\n`,
    );
    const onReady = jest.fn();
    const supervisor = createChildSupervisor({ mode: 'pipe', entry, log: silentLog(), onReady, onExit: jest.fn() });
    try {
      await supervisor.start();
      expect(onReady).toHaveBeenCalledTimes(1);
      const child = supervisor.current();
      const reply = await new Promise<unknown>((resolve) => {
        child?.once('message', resolve);
        child?.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
      });
      expect(reply).toEqual({ jsonrpc: '2.0', id: 1, result: 'pong' });
    } finally {
      await supervisor.stop();
    }
  }, 20_000);

  it('rejects start when the child exits during boot', async () => {
    const entry = path.join(dir, 'crash.js');
    fs.writeFileSync(entry, 'process.exit(2);\n');
    const supervisor = createChildSupervisor({
      mode: 'pipe',
      entry,
      log: silentLog(),
      onReady: jest.fn(),
      onExit: jest.fn(),
    });
    await expect(supervisor.start()).rejects.toThrow('child exited during boot: code=2');
  }, 20_000);

  it('restart replaces the child', async () => {
    const entry = path.join(dir, 'server.js');
    fs.writeFileSync(entry, `process.send({ __frontmcp: 'ready' });\nsetInterval(() => {}, 1000);\n`);
    const pids: Array<number | undefined> = [];
    const onExit = jest.fn();
    const supervisor = createChildSupervisor({
      mode: 'pipe',
      entry,
      log: silentLog(),
      onReady: (child) => void pids.push(child.pid),
      onExit,
    });
    try {
      await supervisor.start();
      await supervisor.restart();
      expect(pids).toHaveLength(2);
      expect(pids[0]).not.toBe(pids[1]);
      expect(onExit).toHaveBeenCalledWith('killed-for-restart');
    } finally {
      await supervisor.stop();
    }
  }, 20_000);

  it('stop() ends a restart that waits for a child that never becomes ready', async () => {
    const entry = path.join(dir, 'server.js');
    const booted = path.join(dir, 'booted');
    fs.writeFileSync(
      entry,
      `const fs = require('node:fs');
if (!fs.existsSync(${JSON.stringify(booted)})) { fs.writeFileSync(${JSON.stringify(booted)}, ''); process.send({ __frontmcp: 'ready' }); }
setInterval(() => {}, 1000);\n`,
    );
    const onReady = jest.fn();
    const supervisor = createChildSupervisor({ mode: 'pipe', entry, log: silentLog(), onReady, onExit: jest.fn() });
    await supervisor.start();
    const first = supervisor.current();
    const restart = supervisor.restart();
    restart.catch(() => undefined);
    while (supervisor.current() === first || supervisor.current() === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const booting = supervisor.current();

    const startedAt = Date.now();
    await supervisor.stop();

    await expect(restart).rejects.toThrow('child exited during boot');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(booting?.exitCode !== null || booting?.signalCode !== null).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('a restart that has not spawned its child when stop() runs spawns none', async () => {
    const entry = path.join(dir, 'server.js');
    fs.writeFileSync(entry, `process.send({ __frontmcp: 'ready' });\nsetInterval(() => {}, 1000);\n`);
    const onReady = jest.fn();
    const supervisor = createChildSupervisor({ mode: 'pipe', entry, log: silentLog(), onReady, onExit: jest.fn() });
    await supervisor.start();

    const restart = supervisor.restart();
    restart.catch(() => undefined);
    await supervisor.stop();

    await expect(restart).rejects.toThrow('the child supervisor is stopped');
    expect(supervisor.current()).toBeUndefined();
    expect(onReady).toHaveBeenCalledTimes(1);
  }, 20_000);
});
