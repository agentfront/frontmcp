/**
 * E2E: a production server must set `auth` (#1633, BC2-026). With none it refuses to start, naming the setting;
 * `auth: { mode: 'public' }` written explicitly serves in production, and a server with no `auth` still serves in
 * development.
 */
import { spawn } from 'node:child_process';

import { expect, test } from '@frontmcp/testing';

const PROJECT = 'demo-e2e-secure-defaults';
const IMPLICIT = 'apps/e2e/demo-e2e-secure-defaults/src/main.implicit-auth.ts';
const PRODUCTION = { NODE_ENV: 'production', MCP_SESSION_SECRET: 'secure-defaults-e2e-session-secret-0123456789' };

test.describe('a production server that writes auth: { mode: public }', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-secure-defaults/src/main.ts',
    project: PROJECT,
    publicMode: true,
    env: PRODUCTION,
  });

  test('serves', async ({ mcp }) => {
    expect(await mcp.tools.call('ping', {})).toBeSuccessful();
  });
});

test.describe('a development server with no auth', () => {
  test.use({ server: IMPLICIT, project: PROJECT, publicMode: true, env: { NODE_ENV: 'development' } });

  test('serves in public mode as before', async ({ mcp }) => {
    expect(await mcp.tools.call('ping', {})).toBeSuccessful();
  });
});

// Started by hand: the fixture would wait for a server that never answers.
describe('a production server with no auth', () => {
  it('refuses to start, naming the setting', async () => {
    const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn('npx', ['tsx', IMPLICIT], {
        cwd: process.cwd(),
        env: { ...process.env, ...PRODUCTION, PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '';
      child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`the server did not exit:\n${text}`));
      }, 45_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, text });
      });
    });

    expect(output.code).not.toBe(0);
    expect(output.text).toContain('A production server must set auth explicitly');
    expect(output.text).toContain('AUTH_MODE_REQUIRED');
  }, 60_000);
});
