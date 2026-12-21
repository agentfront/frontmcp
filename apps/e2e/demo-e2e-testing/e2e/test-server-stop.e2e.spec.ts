/**
 * TestServer.stop() returns only once the server itself is gone: its process has exited and its
 * port refuses connections. A server that drains on SIGTERM (FrontMCP servers do since #712) can
 * outlive the shell it was started through; returning when the shell exits let the next suite's
 * readiness check reach the old server on the reused port.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TestServer } from '@frontmcp/testing';

const serverScript = join(__dirname, 'fixtures', 'slow-shutdown-server.cjs');
const journalScript = join(__dirname, 'fixtures', 'journal-on-sigterm-server.cjs');

function acceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

describe('TestServer.stop()', () => {
  it('waits for a server that outlives its shell to stop listening', async () => {
    const server = await TestServer.start({
      command: `node ${JSON.stringify(serverScript)} & wait`,
      project: 'demo-e2e-testing',
      healthCheckPath: '/',
      env: { LINGER_MS: '1500' },
    });
    const { port } = server.info;
    expect(await acceptsConnections(port)).toBe(true);

    await server.stop();

    expect(await acceptsConnections(port)).toBe(false);
  });

  // The tsx CLI relays SIGTERM to its child and SIGKILLs it when the child has not taken it within 60 ms
  it('lets a server started through the tsx CLI shut down gracefully when it takes SIGTERM late', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-server-stop-'));
    const journal = join(dir, 'journal');
    try {
      const server = await TestServer.start({
        command: `npx tsx ${JSON.stringify(journalScript)}`,
        project: 'demo-e2e-testing',
        healthCheckPath: '/',
        env: { JOURNAL: journal },
      });
      const pid = server.info.pid as number;
      expect(pid).not.toBe(server.info.shellPid);

      // A busy runner: the server runs again only after the relay window
      process.kill(pid, 'SIGSTOP');
      const stopped = server.stop();
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        process.kill(pid, 'SIGCONT');
      } catch {
        // SIGKILLed while stopped
      }
      await stopped;

      expect(readFileSync(journal, 'utf8')).toBe('graceful');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
