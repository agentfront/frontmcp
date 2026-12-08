/**
 * `resolveDevLaunch` — the launch plan `frontmcp dev` and `frontmcp dev --stdio`
 * share (#679).
 *
 * - From a subfolder, `frontmcp.config.*` was found in the parent but `entry`
 *   resolved from the cwd: `Entry override not found: ./src/main.ts`.
 * - The stdio bridge ignored config, `.env` and `PORT` entirely.
 */
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { mkdir, mkdtemp, realpath, rm, writeFile } from '@frontmcp/utils';

import { resolveDevLaunch } from '../dev';

describe('resolveDevLaunch', () => {
  let root: string;
  let sub: string;
  let cwdSpy: jest.SpyInstance;
  let chdirSpy: jest.SpyInstance;
  const savedPort = process.env['PORT'];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'frontmcp-dev-launch-')));
    sub = path.join(root, 'src');
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(sub, 'main.ts'), 'export {};\n');
    await writeFile(path.join(sub, 'other.ts'), 'export {};\n');
    await writeFile(
      path.join(root, 'frontmcp.config.json'),
      JSON.stringify({
        name: 'launch-demo',
        entry: './src/main.ts',
        deployments: [{ target: 'node' }],
        transport: { http: { path: '/mcp' } },
        env: { dev: { FROM_CONFIG: 'yes' } },
      }),
    );
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(sub);
    chdirSpy = jest.spyOn(process, 'chdir').mockImplementation(() => undefined);
    delete process.env['PORT'];
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    chdirSpy.mockRestore();
    if (savedPort === undefined) delete process.env['PORT'];
    else process.env['PORT'] = savedPort;
    await rm(root, { recursive: true, force: true });
  });

  it('runs from the folder holding a config found above the cwd', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4310 } as never);

    expect(chdirSpy).toHaveBeenCalledWith(root);
    expect(launch.cwd).toBe(root);
    expect(launch.movedFrom).toBe(sub);
    expect(launch.entry).toBe(path.join(root, 'src', 'main.ts'));
  });

  it('resolves an --entry typed in the subfolder from the subfolder', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4310, entry: 'other.ts' } as never);

    expect(launch.entry).toBe(path.join(sub, 'other.ts'));
  });

  it('hands the child the port, the configured MCP path and the env overlays', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4311 } as never);

    expect(launch.port).toBe(4311);
    expect(launch.configHttpPath).toBe('/mcp');
    expect(launch.childEnv['PORT']).toBe('4311');
    expect(launch.childEnv['FRONTMCP_HTTP_ENTRY_PATH']).toBe('/mcp');
    expect(launch.childEnv['FROM_CONFIG']).toBe('yes');
  });

  it('does not probe the port when nothing will listen on it (--stdio --serve)', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const busy = (server.address() as net.AddressInfo).port;
    try {
      const launch = await resolveDevLaunch({ _: [], port: busy } as never, { listens: false });
      expect(launch.port).toBe(busy);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends the .env notice to the given logger, never to stdout (dev --stdio)', async () => {
    await writeFile(path.join(root, '.env'), 'FROM_DOTENV_LAUNCH=yes\n');
    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const log = jest.fn();
    try {
      const launch = await resolveDevLaunch({ _: [], port: 4312 } as never, { log });

      expect(launch.childEnv['FROM_DOTENV_LAUNCH']).toBe('yes');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('loaded 1 environment variable'));
      expect(consoleLog).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
      delete process.env['FROM_DOTENV_LAUNCH'];
    }
  });

  it('hands the child the events file: .frontmcp/dev-events.jsonl in the project root by default', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4313 } as never);

    const defaultFile = path.join(root, '.frontmcp', 'dev-events.jsonl');
    expect(launch.eventsFile).toBe(defaultFile);
    expect(launch.childEnv['FRONTMCP_DEV_EVENTS_FILE']).toBe(defaultFile);
    expect(launch.childEnv['FRONTMCP_DEV_EVENTS_IPC']).toBe('');
  });

  it('resolves an --events-file typed in the subfolder from the subfolder', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4314, eventsFile: 'logs/events.jsonl' } as never);

    expect(launch.eventsFile).toBe(path.join(sub, 'logs', 'events.jsonl'));
    expect(launch.childEnv['FRONTMCP_DEV_EVENTS_FILE']).toBe(path.join(sub, 'logs', 'events.jsonl'));
  });

  it('asks the child for its events over IPC when the bridge writes the file (--stdio --serve)', async () => {
    const launch = await resolveDevLaunch({ _: [], port: 4315 } as never, { listens: false, eventsOverIpc: true });

    expect(launch.eventsFile).toBe(path.join(root, '.frontmcp', 'dev-events.jsonl'));
    expect(launch.childEnv['FRONTMCP_DEV_EVENTS_IPC']).toBe('1');
    expect(launch.childEnv['FRONTMCP_DEV_EVENTS_FILE']).toBe('');
  });

  it('with --no-events, names no events file and clears one the shell set', async () => {
    process.env['FRONTMCP_DEV_EVENTS_FILE'] = '/elsewhere/events.jsonl';
    try {
      const launch = await resolveDevLaunch({ _: [], port: 4316, noEvents: true } as never);

      expect(launch.eventsFile).toBeUndefined();
      expect(launch.childEnv['FRONTMCP_DEV_EVENTS_FILE']).toBe('');
      expect(launch.childEnv['FRONTMCP_DEV_EVENTS_IPC']).toBe('');
    } finally {
      delete process.env['FRONTMCP_DEV_EVENTS_FILE'];
    }
  });

  it('with autoPortWhenUnset, picks a free port instead of failing on a busy default', async () => {
    const log = jest.fn();
    const launch = await resolveDevLaunch({ _: [] } as never, { autoPortWhenUnset: true, log });

    expect(launch.port).toBeGreaterThanOrEqual(3000);
    expect(launch.childEnv['PORT']).toBe(String(launch.port));
  });

  describe('one port order (BC2-022)', () => {
    async function configurePort(http: Record<string, unknown>): Promise<void> {
      await writeFile(
        path.join(root, 'frontmcp.config.json'),
        JSON.stringify({
          name: 'launch-demo',
          entry: './src/main.ts',
          deployments: [{ target: 'node' }],
          transport: { http },
        }),
      );
    }

    it('puts --port, then PORT, ahead of transport.http.port, and sends them to the server as PORT', async () => {
      await configurePort({ port: 4317 });
      process.env['PORT'] = '4319';
      const log = jest.fn();

      const fromEnv = await resolveDevLaunch({ _: [] } as never, { log });
      const fromFlag = await resolveDevLaunch({ _: [], port: 4320 } as never, { log });

      expect([fromEnv.port, fromFlag.port]).toEqual([4319, 4320]);
      expect([fromEnv.childEnv['PORT'], fromFlag.childEnv['PORT']]).toEqual(['4319', '4320']);
      expect(fromEnv.childEnv['FRONTMCP_HTTP_PORT']).toBeUndefined();
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('PORT'));
    });

    it("sends transport.http.port as FRONTMCP_HTTP_PORT, behind the code's http.port", async () => {
      await configurePort({ port: 4317 });
      delete process.env['PORT'];

      const launch = await resolveDevLaunch({ _: [] } as never, { log: jest.fn() });

      expect(launch.port).toBe(4317);
      expect(launch.childEnv['FRONTMCP_HTTP_PORT']).toBe('4317');
      expect(launch.childEnv['PORT']).toBeUndefined();
    });

    it('sends the port a --tunnel forwards to as PORT, so a hard-coded http.port cannot move the server off it', async () => {
      await configurePort({ port: 4317 });
      delete process.env['PORT'];

      const launch = await resolveDevLaunch({ _: [], tunnel: true } as never, { log: jest.fn() });

      expect(launch.port).toBe(4317);
      expect(launch.childEnv['PORT']).toBe('4317');
      expect(launch.childEnv['FRONTMCP_HTTP_PORT']).toBeUndefined();
    });

    it('sends a port --auto-port picked as PORT, ahead of a hard-coded http.port on the busy one', async () => {
      const holder = net.createServer();
      await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
      const busyPort = (holder.address() as net.AddressInfo).port;
      try {
        await configurePort({ port: busyPort });
        const launch = await resolveDevLaunch({ _: [], autoPort: true } as never, { log: jest.fn() });

        expect(launch.port).not.toBe(busyPort);
        expect(launch.childEnv['PORT']).toBe(String(launch.port));
        expect(launch.childEnv['FRONTMCP_HTTP_PORT']).toBeUndefined();
      } finally {
        await new Promise((resolve) => holder.close(resolve));
      }
    });

    it('keeps a free transport.http.port behind code under --auto-port', async () => {
      await configurePort({ port: 4317 });

      const launch = await resolveDevLaunch({ _: [], autoPort: true } as never, { log: jest.fn() });

      expect(launch.port).toBe(4317);
      expect(launch.childEnv['FRONTMCP_HTTP_PORT']).toBe('4317');
      expect(launch.childEnv['PORT']).toBeUndefined();
    });

    it('says once that transport.http.preferEnvPort is no longer an option, naming BC2-022', async () => {
      await configurePort({ port: 4317, preferEnvPort: false });
      process.env['PORT'] = '4319';
      const log = jest.fn();

      const launch = await resolveDevLaunch({ _: [] } as never, { log });

      expect(launch.port).toBe(4319);
      const notices = log.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('preferEnvPort'));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('#bc2-022-one-port-precedence-with-the-process-environment-first');
    });
  });
});
