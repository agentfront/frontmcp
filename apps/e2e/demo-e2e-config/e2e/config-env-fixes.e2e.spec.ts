/**
 * E2E tests for how ConfigPlugin reads the environment:
 * - a schema's number and boolean fields get numbers and booleans, from `.env` and from the process;
 * - which value wins for a variable set in both: the environment by default, `.env` with `envPrecedence: 'file'`;
 * - no "Context property 'config' already exists" warning at startup;
 * - the one port order (BC2-022): `PORT`, a `PORT` in `.env`, `http.port`, `FRONTMCP_HTTP_PORT`, then 3000; and one
 *   warning for the removed `applyPort`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@frontmcp/testing';

const textOf = (result: { raw: { content?: Array<{ type: string; text?: string }> } }): string =>
  result.raw.content?.find((part) => part.type === 'text')?.text ?? '';

test.describe('Schema fields from the environment', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/typed.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
    env: { DESK_PAGESIZE: '50', DESK_DEBUG: 'true', DESK_NAME: '42' },
  });

  test('serve numbers and booleans for z.number() and z.boolean() fields', async ({ mcp }) => {
    const result = await mcp.tools.call('get-typed-config', {});

    expect(result).toBeSuccessful();
    expect(JSON.parse(textOf(result))).toEqual({
      maxconnections: { value: 10, type: 'number' },
      featureflag: { value: false, type: 'boolean' },
      pagesize: { value: 50, type: 'number' },
      debug: { value: true, type: 'boolean' },
      name: { value: '42', type: 'string' },
    });
  });
});

test.describe('A variable set in the environment and in .env, by default', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/precedence.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
    env: { APP_NAME: 'from-shell' },
  });

  test("serves the environment's value without a schema, and does not warn", async ({ mcp, server }) => {
    const result = await mcp.tools.call('get-config', { key: 'APP_NAME' });

    expect(result).toHaveTextContent('from-shell');
    expect(server.getLogs().join('\n')).not.toContain('envPrecedence');
  });

  test("does not warn that the 'config' context property already exists", async ({ server }) => {
    expect(server.getLogs().join('\n')).not.toContain("Context property 'config' already exists");
  });
});

test.describe("A variable set in the environment and in .env, with envPrecedence: 'file'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/precedence.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
    env: { APP_NAME: 'from-shell', CONFIG_E2E_ENV_PRECEDENCE: 'file' },
  });

  test('serves the .env value, without a warning', async ({ mcp, server }) => {
    const result = await mcp.tools.call('get-config', { key: 'APP_NAME' });

    expect(result).toHaveTextContent('ConfigPluginE2E');
    expect(server.getLogs().join('\n')).not.toContain('envPrecedence');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PORT in .env: the harness always sets PORT, so these start the server themselves, without it
// ─────────────────────────────────────────────────────────────────────────────

/** A port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port')),
      );
    });
  });
}

/** Whether `/healthz` answers on the port. */
async function answers(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
  } catch {
    return false;
  }
}

interface StartedServer {
  child: ChildProcess;
  output: () => string;
}

/** Start `port.main.ts` with `env` and no other PORT or FRONTMCP_HTTP_PORT, and wait until `port` answers. */
async function startPortServer(env: Record<string, string>, port: number): Promise<StartedServer> {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  delete inherited['PORT'];
  delete inherited['FRONTMCP_HTTP_PORT'];
  const childEnv: NodeJS.ProcessEnv = { ...inherited, ...env, FORCE_COLOR: '0', NO_COLOR: '1' };
  let output = '';
  const child = spawn('npx', ['tsx', join(__dirname, '../src/port.main.ts')], { env: childEnv, detached: true });
  child.stdout?.on('data', (data: Buffer) => (output += data.toString()));
  child.stderr?.on('data', (data: Buffer) => (output += data.toString()));
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (await answers(port)) return { child, output: () => output };
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  stopServer({ child, output: () => output });
  throw new Error(`the server did not answer on ${port}:\n${output}`);
}

function stopServer(server: StartedServer): void {
  if (server.child.pid && server.child.exitCode === null) {
    try {
      process.kill(-server.child.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

describe('PORT in .env', () => {
  let dir: string;
  let filePort: number;
  let started: StartedServer | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'frontmcp-e2e-config-port-'));
    filePort = await freePort();
    await writeFile(join(dir, '.env'), `PORT=${filePort}\n`);
  });

  afterEach(async () => {
    if (started) stopServer(started);
    started = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('listens on the PORT of .env, ahead of http.port', async () => {
    const httpPort = await freePort();

    started = await startPortServer({ CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_HTTP_PORT: String(httpPort) }, filePort);

    expect(await answers(httpPort)).toBe(false);
    expect(started.output()).not.toContain('applyPort');
  });

  it('listens on the PORT of the environment, ahead of .env and http.port', async () => {
    const envPort = await freePort();
    const httpPort = await freePort();

    started = await startPortServer(
      { CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_HTTP_PORT: String(httpPort), PORT: String(envPort) },
      envPort,
    );

    expect(await answers(filePort)).toBe(false);
    expect(await answers(httpPort)).toBe(false);
  });

  it('puts http.port ahead of FRONTMCP_HTTP_PORT, the port frontmcp.config sets', async () => {
    await writeFile(join(dir, '.env'), 'OTHER=1\n');
    const configPort = await freePort();
    const httpPort = await freePort();

    started = await startPortServer(
      { CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_HTTP_PORT: String(httpPort), FRONTMCP_HTTP_PORT: String(configPort) },
      httpPort,
    );
    expect(await answers(configPort)).toBe(false);
    stopServer(started);

    started = await startPortServer({ CONFIG_E2E_PORT_DIR: dir, FRONTMCP_HTTP_PORT: String(configPort) }, configPort);
    expect(await answers(configPort)).toBe(true);
  });

  it('warns once that applyPort is no longer an option, naming BC2-022, and still applies the PORT of .env', async () => {
    started = await startPortServer({ CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_APPLY_PORT: 'false' }, filePort);

    const warnings = started
      .output()
      .split('\n')
      .filter((line) => line.includes('applyPort'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('#bc2-022-one-port-precedence-with-the-process-environment-first');
  });
});
