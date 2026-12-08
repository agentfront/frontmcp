import type { ChildProcess } from 'node:child_process';

import type { JsonRpcFrame, UpstreamClient } from '@frontmcp/utils';

import type { ChildReadyInfo } from '../child-supervisor';
import { runDevBridge } from '../index';

const supervisorStop = jest.fn(async () => undefined);
const supervisorStart = jest.fn(async () => undefined);
const supervisorRestart = jest.fn(async () => undefined);
let watcherOptions: { onChange?: (trigger: string) => void } = {};
const watcherStop = jest.fn();
const framerWrite = jest.fn(async (_frame: JsonRpcFrame) => undefined);
const framerStop = jest.fn();
const fsmOnChildReady = jest.fn();
let framerOptions: { onClose?: () => void } = {};
let supervisorOptions: { onReady?: (child: ChildProcess, info: ChildReadyInfo) => Promise<void> } = {};
let fsmOptions: { forward?: (frame: JsonRpcFrame) => Promise<void> } = {};
/** Upstreams handed out by `createHttpUpstream`, in order. */
const upstreams: UpstreamClient[] = [];

jest.mock('../log', () => ({
  createBridgeLogger: async () => ({
    path: undefined,
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    reloadEvent: jest.fn(),
    close: async () => undefined,
  }),
}));
const mockSdkPredatesReadySentinel = jest.fn((_directory: string) => false);
jest.mock('../child-supervisor', () => ({
  createChildSupervisor: (options: typeof supervisorOptions) => {
    supervisorOptions = options;
    return { start: supervisorStart, stop: supervisorStop, restart: supervisorRestart };
  },
  resolveChildCommand: () => ({ command: process.execPath, args: [] }),
  resolveProjectTsxLoader: () => undefined,
  sdkPredatesReadySentinel: (directory: string) => mockSdkPredatesReadySentinel(directory),
}));
jest.mock('../watcher', () => ({
  createDevWatcher: (options: typeof watcherOptions) => {
    watcherOptions = options;
    return { start: jest.fn(), stop: watcherStop };
  },
}));
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  createStdioFramer: (options: { onClose?: () => void }) => {
    framerOptions = options;
    return { start: jest.fn(), stop: framerStop, write: framerWrite };
  },
  createHttpUpstream: () => {
    const next = upstreams.shift();
    if (!next) throw new Error('no upstream prepared for this test');
    return next;
  },
  createPipeUpstream: () => {
    throw new Error('pipe mode is not used here');
  },
  createBridgeStateMachine: (options: typeof fsmOptions) => {
    fsmOptions = options;
    return {
      enqueue: jest.fn(),
      relayUpstream: jest.fn(),
      onChildReady: fsmOnChildReady,
      onChildExit: jest.fn(),
      onBootStart: jest.fn(),
      onReloadDeadline: jest.fn(),
      onWatcherEvent: jest.fn(),
      stop: async () => undefined,
    };
  },
}));
jest.mock('../../dev', () => ({
  resolveDevLaunch: async () => ({
    cwd: '/proj',
    entry: '/proj/src/main.ts',
    port: 3000,
    childEnv: {},
    resolved: { effectiveEnv: {} },
  }),
}));

describe('runDevBridge lifecycle (dev --stdio must not return while the child is running)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    framerOptions = {};
    supervisorOptions = {};
    watcherOptions = {};
    fsmOptions = {};
    upstreams.length = 0;
  });

  it('stays pending until stdin closes, then stops the child and resolves', async () => {
    let settled = false;
    const run = runDevBridge({ _: [], stdio: true } as never).then(() => {
      settled = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);
    expect(supervisorStop).not.toHaveBeenCalled();

    framerOptions.onClose?.();
    await run;

    expect(settled).toBe(true);
    expect(supervisorStop).toHaveBeenCalledTimes(1);
    expect(watcherStop).toHaveBeenCalledTimes(1);
  });

  it("reads the SDK version from the folder of the entry it launches, not the command's folder", async () => {
    const run = runDevBridge({ _: [], stdio: true } as never);
    await new Promise((r) => setTimeout(r, 25));
    framerOptions.onClose?.();
    await run;

    expect(mockSdkPredatesReadySentinel).toHaveBeenCalledWith('/proj/src');
  });

  it('shuts down after boot when stdin closed while the first child was still starting', async () => {
    let releaseBoot: () => void = () => undefined;
    supervisorStart.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          releaseBoot = () => resolve(undefined);
        }),
    );

    const run = runDevBridge({ _: [], stdio: true } as never);
    await new Promise((r) => setTimeout(r, 10));
    framerOptions.onClose?.();
    expect(supervisorStop).not.toHaveBeenCalled();

    releaseBoot();
    await run;

    expect(supervisorStop).toHaveBeenCalledTimes(1);
  });

  it('does not restart the child for a change seen just before shutdown', async () => {
    const run = runDevBridge({ _: [], stdio: true } as never);
    await new Promise((r) => setTimeout(r, 10));

    watcherOptions.onChange?.('src/a.ts');
    framerOptions.onClose?.();
    await run;

    expect(supervisorRestart).not.toHaveBeenCalled();
    expect(supervisorStop).toHaveBeenCalledTimes(1);
  });

  it('stops the child before it waits on a restart in progress, so a child that never becomes ready does not hold it', async () => {
    let releaseRestart: () => void = () => undefined;
    supervisorRestart.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          releaseRestart = () => resolve(undefined);
        }),
    );
    supervisorStop.mockImplementationOnce(async () => {
      releaseRestart();
      return undefined;
    });
    const run = runDevBridge({ _: [], stdio: true } as never);
    await new Promise((r) => setTimeout(r, 10));

    watcherOptions.onChange?.('src/a.ts');
    await new Promise((r) => setTimeout(r, 10));
    expect(supervisorRestart).toHaveBeenCalledTimes(1);
    framerOptions.onClose?.();

    await expect(
      Promise.race([run.then(() => 'stopped'), new Promise((r) => setTimeout(r, 500, 'hung'))]),
    ).resolves.toBe('stopped');
    expect(supervisorStop).toHaveBeenCalledTimes(1);
  });

  it('runs one restart at a time: changes seen during a restart queue a single one after it', async () => {
    const releases: Array<() => void> = [];
    supervisorRestart.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          releases.push(() => resolve(undefined));
        }),
    );
    try {
      const run = runDevBridge({ _: [], stdio: true } as never);
      await new Promise((r) => setTimeout(r, 10));

      watcherOptions.onChange?.('src/a.ts');
      await new Promise((r) => setTimeout(r, 10));
      watcherOptions.onChange?.('src/b.ts');
      watcherOptions.onChange?.('src/c.ts');
      await new Promise((r) => setTimeout(r, 10));
      expect(supervisorRestart).toHaveBeenCalledTimes(1);

      releases[0]();
      await new Promise((r) => setTimeout(r, 10));
      expect(supervisorRestart).toHaveBeenCalledTimes(2);

      releases[1]();
      await new Promise((r) => setTimeout(r, 10));
      expect(supervisorRestart).toHaveBeenCalledTimes(2);
      framerOptions.onClose?.();
      await run;
    } finally {
      supervisorRestart.mockReset();
      supervisorRestart.mockImplementation(async () => undefined);
    }
  });

  // #728 — the HTTP loopback forwarded to a port nothing listened on
  it('refuses a child that listens on a Unix socket and points to --serve', async () => {
    const stderrWrite = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const run = runDevBridge({ _: [], stdio: true } as never);
      await new Promise((r) => setTimeout(r, 10));
      const { onReady } = supervisorOptions;
      if (!onReady) throw new Error('bridge did not wire the supervisor');

      await expect(onReady({} as ChildProcess, { socketPath: '/tmp/mcp.sock', path: '/' })).rejects.toThrow(
        'the server listens on the Unix socket /tmp/mcp.sock (http.socketPath), which the HTTP loopback cannot reach; run `frontmcp dev --stdio --serve`',
      );
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('frontmcp dev --stdio --serve'));
      expect(fsmOnChildReady).not.toHaveBeenCalled();

      framerOptions.onClose?.();
      await run;
    } finally {
      stderrWrite.mockRestore();
    }
  });

  describe('a restarted child', () => {
    const child = {} as ChildProcess;
    const initialize: JsonRpcFrame = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };

    function fakeUpstream(reinitialize: UpstreamClient['reinitialize']): UpstreamClient & { close: jest.Mock } {
      return { send: jest.fn(async () => undefined), reinitialize, close: jest.fn(async () => undefined) };
    }

    /** Boot the bridge, attach the first child and let the client initialize through it. */
    async function bootWithInitializedClient(): Promise<{
      run: Promise<void>;
      onReady: NonNullable<typeof supervisorOptions.onReady>;
    }> {
      const run = runDevBridge({ _: [], stdio: true } as never);
      await new Promise((r) => setTimeout(r, 10));
      const { onReady } = supervisorOptions;
      const { forward } = fsmOptions;
      if (!onReady || !forward) throw new Error('bridge did not wire the supervisor and the FSM');
      await onReady(child, {});
      await forward(initialize);
      await forward({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(fsmOnChildReady).toHaveBeenCalledTimes(1);
      return { run, onReady };
    }

    async function stop(run: Promise<void>): Promise<void> {
      framerOptions.onClose?.();
      await run;
    }

    it('gets the client handshake replayed, announces list changes, then drains', async () => {
      const reinitialize = jest.fn(async () => ({ capabilities: { tools: { listChanged: true } } }));
      upstreams.push(fakeUpstream(jest.fn()), fakeUpstream(reinitialize));
      const { run, onReady } = await bootWithInitializedClient();

      await onReady(child, {});

      expect(reinitialize).toHaveBeenCalledWith(initialize, true);
      expect(framerWrite).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      expect(fsmOnChildReady).toHaveBeenCalledTimes(2);
      await stop(run);
    });

    it('stops without waiting on a handshake replay in progress: it closes the upstream being replayed', async () => {
      let abortReplay: (error: Error) => void = () => undefined;
      const replaying = fakeUpstream(
        () =>
          new Promise((_, reject) => {
            abortReplay = reject;
          }),
      );
      replaying.close.mockImplementation(async () => abortReplay(new Error('aborted')));
      upstreams.push(fakeUpstream(jest.fn()), replaying);
      const { run, onReady } = await bootWithInitializedClient();
      supervisorRestart.mockImplementationOnce(() => onReady(child, {}).then(() => undefined));

      watcherOptions.onChange?.('src/a.ts');
      await new Promise((r) => setTimeout(r, 10));
      framerOptions.onClose?.();

      await expect(
        Promise.race([run.then(() => 'stopped'), new Promise((r) => setTimeout(r, 500, 'hung'))]),
      ).resolves.toBe('stopped');
      expect(replaying.close).toHaveBeenCalled();
      expect(fsmOnChildReady).toHaveBeenCalledTimes(1);
      expect(supervisorStop).toHaveBeenCalledTimes(1);
    });

    it('stops the framer first, so a list-changed write the client never drains does not hold shutdown', async () => {
      let releaseWrite: () => void = () => undefined;
      framerStop.mockImplementationOnce(() => releaseWrite());
      framerWrite.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            releaseWrite = () => resolve(undefined);
          }),
      );
      const restarted = fakeUpstream(async () => ({ capabilities: { tools: { listChanged: true } } }));
      upstreams.push(fakeUpstream(jest.fn()), restarted);
      const { run, onReady } = await bootWithInitializedClient();
      let launch: Promise<void> = Promise.resolve();
      supervisorRestart.mockImplementationOnce(() => (launch = onReady(child, {})).then(() => undefined));

      watcherOptions.onChange?.('src/a.ts');
      await new Promise((r) => setTimeout(r, 10));
      expect(framerWrite).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      framerOptions.onClose?.();

      await expect(
        Promise.race([run.then(() => 'stopped'), new Promise((r) => setTimeout(r, 500, 'hung'))]),
      ).resolves.toBe('stopped');
      await expect(launch).rejects.toThrow('the dev bridge is shutting down');
      expect(restarted.close).toHaveBeenCalled();
      expect(fsmOnChildReady).toHaveBeenCalledTimes(1);
    });

    it('fails the launch, without draining into it, when the replayed handshake fails', async () => {
      const failing = fakeUpstream(async () => {
        throw new Error('replayed initialize failed: boom');
      });
      upstreams.push(fakeUpstream(jest.fn()), failing);
      const { run, onReady } = await bootWithInitializedClient();

      // A rejected onReady makes the supervisor stop the child; nothing drains into it.
      await expect(onReady(child, {})).rejects.toThrow('replayed initialize failed: boom');
      expect(fsmOnChildReady).toHaveBeenCalledTimes(1);
      expect(failing.close).toHaveBeenCalled();
      await stop(run);
    });
  });
});
