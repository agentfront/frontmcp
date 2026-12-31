import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { TestServer } from '../test-server';

// stop() finds the server under its wrappers with lsof
const hasLsof = process.platform !== 'win32' && !spawnSync('lsof', ['-v']).error;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
  (hasLsof ? it : it.skip)(
    'stops a background process the command started, after the shell has exited',
    async () => {
      const workerPidFile = path.join(dir, 'worker.pid');
      const server = path.join(dir, 'server.js');
      const worker = path.join(dir, 'worker.js');
      fs.writeFileSync(
        server,
        [
          "const http = require('node:http');",
          "const listener = http.createServer((_req, res) => res.end('ok')).listen(Number(process.env.PORT));",
          "process.on('SIGTERM', () => listener.close(() => process.exit(0)));",
        ].join('\n'),
      );
      fs.writeFileSync(
        worker,
        "require('node:fs').writeFileSync(process.env.WORKER_PID, String(process.pid));\nsetInterval(() => undefined, 1000);",
      );

      const testServer = await TestServer.start({
        command: `node ${JSON.stringify(worker)} & node ${JSON.stringify(server)}`,
        healthCheckPath: '/',
        startupTimeout: 20_000,
        env: { WORKER_PID: workerPidFile },
      });
      // The health check can pass before the background process has written its file
      while (!fs.existsSync(workerPidFile) || fs.statSync(workerPidFile).size === 0) await sleep(20);
      const workerPid = Number(fs.readFileSync(workerPidFile, 'utf8'));
      try {
        await testServer.stop();

        // The system takes a moment to clear an ended process away
        for (let waited = 0; isRunning(workerPid) && waited < 1_000; waited += 20) await sleep(20);
        expect(isRunning(workerPid)).toBe(false);
      } finally {
        if (isRunning(workerPid)) process.kill(workerPid, 'SIGKILL');
      }
    },
    30_000,
  );
});
