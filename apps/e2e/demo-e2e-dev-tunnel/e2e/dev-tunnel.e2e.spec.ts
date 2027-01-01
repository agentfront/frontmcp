/**
 * E2E: `frontmcp dev --tunnel` (#1575). A tunnel forwards public requests to the dev server with the public host in
 * `Host`, as ngrok does. Started with the environment the CLI gives it behind a tunnel, the server accepts those
 * requests and reports the public URL; without it, its Host check refuses them. A tunnel that cannot open ends the
 * command with the provider's reason.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { resolveDevLaunch } from '../../../../libs/cli/src/commands/dev/dev';
import { tunnelEnv } from '../../../../libs/cli/src/commands/dev/tunnel/tunnel';

const PUBLIC_URL = 'https://calm-otter.example.test';

/** A stand-in for the tunnel: forwards to `port` with the public host in `Host`. */
async function startTunnel(port: number): Promise<{ url: string; close: () => Promise<void> }> {
  const proxy: Server = createServer((incoming, outgoing) => {
    const forwarded = request(
      {
        host: '127.0.0.1',
        port,
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: new URL(PUBLIC_URL).host },
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    incoming.pipe(forwarded);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port: proxyPort } = proxy.address() as AddressInfo;
  return { url: `http://127.0.0.1:${proxyPort}`, close: () => new Promise((resolve) => proxy.close(() => resolve())) };
}

describe('frontmcp dev --tunnel E2E', () => {
  const servers: TestServer[] = [];
  const tunnels: Array<{ close: () => Promise<void> }> = [];

  afterAll(async () => {
    await Promise.all(tunnels.map((tunnel) => tunnel.close()));
    await Promise.all(servers.map((server) => server.stop()));
  });

  async function serve(withTunnelEnv: boolean) {
    const port = 50830 + servers.length;
    const env = withTunnelEnv ? tunnelEnv(PUBLIC_URL, port, {}) : {};
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-dev-tunnel/src/main.ts',
      port,
      env: env as Record<string, string>,
      startupTimeout: 60_000,
    });
    servers.push(server);
    const tunnel = await startTunnel(port);
    tunnels.push(tunnel);
    return { server, tunnel };
  }

  it('serves MCP through the tunnel and reports the public URL', async () => {
    const { tunnel } = await serve(true);
    const client = await McpTestClient.create({
      baseUrl: `${tunnel.url}/`,
      transport: 'streamable-http',
    }).buildAndConnect();
    try {
      const result = await client.tools.call('public_url', {});

      expect(result).toBeSuccessful();
      expect(result.json<{ serverUrl: string }>().serverUrl).toBe(PUBLIC_URL);
    } finally {
      await client.disconnect();
    }
  });

  it("refuses the tunnel's requests when the server was not started for it", async () => {
    const { tunnel } = await serve(false);

    const response = await fetch(`${tunnel.url}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } },
      }),
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it('starts the server on the port the tunnel forwards to, though the app hard-codes another', async () => {
    const tunnelPort = 50835;
    const project = mkdtempSync(path.join(tmpdir(), 'frontmcp-dev-tunnel-'));
    const entry = path.resolve('apps/e2e/demo-e2e-dev-tunnel/src/main.ts');
    writeFileSync(
      path.join(project, 'frontmcp.config.json'),
      JSON.stringify({
        name: 'tunnel-port',
        entry,
        deployments: [{ target: 'node' }],
        transport: { http: { port: tunnelPort } },
      }),
    );
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(project);
    const savedPort = process.env['PORT'];
    delete process.env['PORT'];
    let launch: Awaited<ReturnType<typeof resolveDevLaunch>>;
    try {
      launch = await resolveDevLaunch({ _: [], tunnel: true } as never, { log: () => undefined });
    } finally {
      cwd.mockRestore();
      if (savedPort !== undefined) process.env['PORT'] = savedPort;
      rmSync(project, { recursive: true, force: true });
    }

    const child = spawn(process.execPath, ['--import', 'tsx', entry], { env: launch.childEnv, stdio: 'ignore' });
    try {
      let status: number | undefined;
      for (const until = Date.now() + 50_000; status === undefined && Date.now() < until;) {
        status = await fetch(`http://127.0.0.1:${launch.port}/`, { method: 'GET' }).then(
          (response) => response.status,
          () => undefined,
        );
        if (status === undefined) await new Promise((resolve) => setTimeout(resolve, 250));
      }

      expect(launch.port).toBe(tunnelPort);
      expect(status).toBeDefined();
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }, 60_000);

  it('ends with the reason ngrok gives, with the name of the variable where ngrok quotes the token', async () => {
    const project = mkdtempSync(path.join(tmpdir(), 'frontmcp-dev-tunnel-'));
    const ngrok = path.join(project, 'node_modules', '@ngrok', 'ngrok');
    mkdirSync(ngrok, { recursive: true });
    writeFileSync(path.join(ngrok, 'package.json'), JSON.stringify({ name: '@ngrok/ngrok', main: 'index.js' }));
    writeFileSync(
      path.join(ngrok, 'index.js'),
      "exports.forward = async () => { throw new Error('Your authtoken: ' + process.env.NGROK_AUTHTOKEN); };",
    );
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'tunnel-reason', main: 'main.ts' }));
    writeFileSync(path.join(project, 'main.ts'), '');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NGROK_AUTHTOKEN: 'my-ngrok-authtoken',
      TSX_TSCONFIG_PATH: path.resolve('tsconfig.base.json'),
    };
    delete env['PORT'];

    const child = spawn(
      process.execPath,
      ['--import', require.resolve('tsx'), path.resolve('libs/cli/src/core/cli.ts'), 'dev', '--tunnel', '--auto-port'],
      { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    try {
      const exitCode = await new Promise((resolve) => child.once('close', resolve));

      expect(output).toContain('ngrok could not open the tunnel: Your authtoken: <NGROK_AUTHTOKEN>');
      expect(output).not.toContain('my-ngrok-authtoken');
      expect(exitCode).toBe(1);
    } finally {
      child.kill('SIGTERM');
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);
});
