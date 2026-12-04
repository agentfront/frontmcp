/**
 * E2E tests for how ConfigPlugin reads the environment:
 * - a schema's number and boolean fields get numbers and booleans, from `.env` and from the process;
 * - which value wins for a variable set in both (`envPrecedence`, and the default with its warning);
 * - no "Context property 'config' already exists" warning at startup;
 * - a `PORT` in `.env` and the server's port (`applyPort`, and the default with its warning).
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

  test('serves the .env value without a schema, and warns once naming the variable', async ({ mcp, server }) => {
    const result = await mcp.tools.call('get-config', { key: 'APP_NAME' });

    expect(result).toHaveTextContent('ConfigPluginE2E');
    const warnings = server
      .getLogs()
      .join('\n')
      .split('\n')
      .filter((line) => line.includes('envPrecedence'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('APP_NAME');
    expect(warnings[0]).toContain("The default becomes 'process' in 2.0");
    expect(warnings[0]).not.toContain('from-shell');
  });

  test("does not warn that the 'config' context property already exists", async ({ server }) => {
    expect(server.getLogs().join('\n')).not.toContain("Context property 'config' already exists");
  });
});

test.describe("A variable set in the environment and in .env, with envPrecedence: 'process'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/precedence.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
    env: { APP_NAME: 'from-shell', CONFIG_E2E_ENV_PRECEDENCE: 'process' },
  });

  test("serves the environment's value, without the warning", async ({ mcp, server }) => {
    const result = await mcp.tools.call('get-config', { key: 'APP_NAME' });

    expect(result).toHaveTextContent('from-shell');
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

/** Start `port.main.ts` without PORT in its environment, and wait until `port` answers. */
async function startPortServer(env: Record<string, string>, port: number): Promise<StartedServer> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, FORCE_COLOR: '0', NO_COLOR: '1' };
  delete childEnv['PORT'];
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

  it('by default, the server keeps its port and warns once, naming PORT and applyPort', async () => {
    const httpPort = await freePort();

    started = await startPortServer({ CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_HTTP_PORT: String(httpPort) }, httpPort);

    expect(await answers(filePort)).toBe(false);
    const warnings = started
      .output()
      .split('\n')
      .filter((line) => line.includes('applyPort'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('PORT is set in a .env file');
    expect(warnings[0]).toContain('In 2.0');
    expect(warnings[0]).not.toContain(String(filePort));
  });

  it('with applyPort: true, the server listens on the PORT of .env, without the warning', async () => {
    started = await startPortServer({ CONFIG_E2E_PORT_DIR: dir, CONFIG_E2E_APPLY_PORT: '1' }, filePort);

    expect(await answers(filePort)).toBe(true);
    expect(started.output()).not.toContain('applyPort');
  });
});
