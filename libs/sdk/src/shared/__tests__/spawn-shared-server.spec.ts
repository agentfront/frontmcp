import { EventEmitter } from 'node:events';

import { SHARED_SERVE_ENV, SHARED_START_LOCK_ENV, spawnSharedServer } from '../ensure-shared-server';

class FakeChild extends EventEmitter {
  readonly unref = jest.fn();
}

const spawn = jest.fn();

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  getSpawnFn: () => spawn,
}));

describe('spawnSharedServer', () => {
  let child: FakeChild;

  beforeEach(() => {
    child = new FakeChild();
    spawn.mockReset().mockReturnValue(child);
  });

  it("runs this process's entry again, detached and unwatched, as the key's server", () => {
    const spawned = spawnSharedServer('notes', 'holder-1');

    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [...process.execArgv, ...process.argv.slice(1)],
      expect.objectContaining({ cwd: process.cwd(), detached: true, stdio: 'ignore', windowsHide: true }),
    );
    const [, , options] = spawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
    expect(options.env[SHARED_SERVE_ENV]).toBe('notes');
    expect(options.env[SHARED_START_LOCK_ENV]).toBe('holder-1');
    expect(child.unref).toHaveBeenCalled();
    expect(spawned.exitReason).toBeUndefined();
  });

  it("runs the entry the session names for a key it moves to, from that entry's folder and without arguments", () => {
    spawnSharedServer('checkout-b', 'holder-2', '/srv/checkout-b/dist/shared.js');

    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [...process.execArgv, '/srv/checkout-b/dist/shared.js'],
      expect.objectContaining({ cwd: '/srv/checkout-b/dist', detached: true, stdio: 'ignore' }),
    );
    const [, , options] = spawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
    expect(options.env[SHARED_SERVE_ENV]).toBe('checkout-b');
  });

  describe('with the Node flags of a session being debugged', () => {
    const execArgv = [...process.execArgv];
    const nodeOptions = process.env['NODE_OPTIONS'];

    afterEach(() => {
      process.execArgv.splice(0, process.execArgv.length, ...execArgv);
      if (nodeOptions === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = nodeOptions;
    });

    it('starts the server with the other flags, and no inspector of its own', () => {
      process.execArgv.splice(0, process.execArgv.length, '--enable-source-maps', '--inspect=0', '--inspect-brk');
      process.env['NODE_OPTIONS'] = '--max-old-space-size=256 --inspect-wait=9229';

      spawnSharedServer('checkout-b', 'holder-3', '/srv/checkout-b/dist/shared.js');

      const [, args, options] = spawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
      expect(args).toEqual(['--enable-source-maps', '/srv/checkout-b/dist/shared.js']);
      expect(options.env['NODE_OPTIONS']).toBe('--max-old-space-size=256');
    });

    it('keeps each quoted value of NODE_OPTIONS whole, and leaves out a quoted inspector flag', () => {
      process.env['NODE_OPTIONS'] =
        '--require "/srv/a  b/preload.cjs" "--inspect-brk=0" --title="say \\"hi\\"" --require C:\\srv\\p.cjs';

      spawnSharedServer('checkout-b', 'holder-4', '/srv/checkout-b/dist/shared.js');

      const [, , options] = spawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
      expect(options.env['NODE_OPTIONS']).toBe(
        '--require "/srv/a  b/preload.cjs" "--title=say \\"hi\\"" --require C:\\srv\\p.cjs',
      );
    });
  });

  it('reports why the server can no longer come up', () => {
    const exited = spawnSharedServer('notes', 'holder-1');
    child.emit('exit', 1, null);
    expect(exited.exitReason).toBe('it exited with code 1');

    child = new FakeChild();
    spawn.mockReturnValue(child);
    const killed = spawnSharedServer('notes', 'holder-1');
    child.emit('exit', null, 'SIGKILL');
    expect(killed.exitReason).toBe('it exited with SIGKILL');

    child = new FakeChild();
    spawn.mockReturnValue(child);
    const missing = spawnSharedServer('notes', 'holder-1');
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('exit', -2, null);
    expect(missing.exitReason).toBe('it could not be started (spawn ENOENT)');
  });
});
