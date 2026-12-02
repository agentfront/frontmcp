/**
 * E2E: one suite on four runtimes with `describeRuntimes` from @frontmcp/testing (#1637): the server in process,
 * over stdio, on the Node HTTP server and as the Worker `frontmcp build --target cloudflare` writes, under
 * `wrangler dev`. A failing test is reported under `runtime: <name>`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { describeRuntimes } from '@frontmcp/testing';

import { serverConfig } from '../fixture-matrix/src/server.config';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-matrix');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');

beforeAll(() => {
  if (!fs.existsSync(FRONTMCP_BIN)) {
    throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
  }
  fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
  execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
    stdio: 'pipe',
  });
}, 170000);

describeRuntimes(
  ['in-process', 'stdio', 'http', 'workers'],
  {
    path: '/mcp',
    inProcess: { server: { ...serverConfig, serve: false } },
    stdio: { command: 'npx', args: ['tsx', 'src/main.ts'], cwd: FIXTURE_DIR },
    http: { command: 'npx tsx src/main.ts', cwd: FIXTURE_DIR },
    workers: { cwd: FIXTURE_DIR },
  },
  (runtime) => {
    it('lists the tools', async () => {
      const { tools } = await runtime.client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['echo']);
    });

    it('calls a tool', async () => {
      const result = await runtime.client.callTool({ name: 'echo', arguments: { message: runtime.runtime } });
      expect(result.content).toEqual([{ type: 'text', text: `Echo: ${runtime.runtime}` }]);
    });

    it('answers a call of an unknown tool with an error', async () => {
      const result = await runtime.client.callTool({ name: 'missing', arguments: {} }).catch((error: Error) => error);
      expect(result instanceof Error || (result as { isError?: boolean }).isError === true).toBe(true);
    });
  },
);
