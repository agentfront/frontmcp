/** E2E: a server that fails to start, or is told to stop, ends by itself: it does not depend on `process.exit()`. */
import * as path from 'node:path';

import { StdioJsonRpcProcess } from './helpers/stdio-json-rpc';

const projectPath = path.join(__dirname, '..');
const BOUND_MS = 20_000;

const orStillRunning = (exitCode: Promise<number | null>) =>
  Promise.race([
    exitCode,
    new Promise<string>((resolve) => setTimeout(() => resolve('still running'), BOUND_MS).unref()),
  ]);

describe('a process whose process.exit() does nothing', () => {
  let server: StdioJsonRpcProcess | undefined;

  afterEach(async () => {
    await server?.kill();
    server = undefined;
  });

  it.each([
    ['stdio', { FRONTMCP_STDIO: '1' }],
    ['HTTP', {}],
  ])(
    'ends with code 1 when its %s server fails to start',
    async (_transport, env) => {
      server = StdioJsonRpcProcess.start('src/exit-entrypoint.ts', projectPath, { ...env, FAIL_START: '1' });

      expect(await orStillRunning(server.whenExited())).toBe(1);
      expect(server.stderrLines.join('\n')).toContain('no settings');
    },
    60_000,
  );

  it('ends with code 0 after SIGTERM', async () => {
    server = StdioJsonRpcProcess.start('src/exit-entrypoint.ts', projectPath);
    await server.logged(/bootstrap complete/);

    expect(await orStillRunning(server.terminate())).toBe(0);
  }, 60_000);
});
