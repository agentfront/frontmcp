import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TestServer } from '../test-server';

// stop() finds the server under its wrappers with lsof
const hasLsof = process.platform !== 'win32' && !spawnSync('lsof', ['-v']).error;

describe('TestServer.stop() with a server started through a wrapper', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-stop-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  (hasLsof ? it : it.skip)(
    'signals the server before the wrapper, which would SIGKILL it on SIGTERM',
    async () => {
      const journal = path.join(dir, 'journal');
      const server = path.join(dir, 'server.js');
      const wrapper = path.join(dir, 'wrapper.js');
      fs.writeFileSync(
        server,
        [
          "const http = require('node:http');",
          "const listener = http.createServer((_req, res) => res.end('ok')).listen(Number(process.env.PORT));",
          'process.on("SIGTERM", () => setTimeout(() => {',
          "  require('node:fs').writeFileSync(process.env.JOURNAL, 'graceful');",
          '  listener.close(() => process.exit(0));',
          '}, 200));',
        ].join('\n'),
      );
      fs.writeFileSync(
        wrapper,
        [
          "const child = require('node:child_process').spawn(process.execPath, [process.argv[2]], { stdio: 'inherit' });",
          "process.on('SIGTERM', () => child.kill('SIGKILL'));",
          "child.on('exit', (code) => process.exit(code ?? 1));",
        ].join('\n'),
      );

      const testServer = await TestServer.start({
        command: `node ${JSON.stringify(wrapper)} ${JSON.stringify(server)}`,
        healthCheckPath: '/',
        startupTimeout: 20_000,
        env: { JOURNAL: journal },
      });
      expect(testServer.info.pid).not.toBe(testServer.info.shellPid);
      await testServer.stop();

      expect(fs.readFileSync(journal, 'utf8')).toBe('graceful');
    },
    30_000,
  );
});
