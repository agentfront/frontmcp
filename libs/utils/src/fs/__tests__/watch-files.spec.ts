import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { WATCH_FILES_RETRY_MS, watchFiles, type FileWatchEvent, type WatchFilesOptions } from '../watch-files';

const mockIsNode = jest.fn(() => true);
jest.mock('../../crypto/runtime', () => ({
  ...jest.requireActual('../../crypto/runtime'),
  isNode: () => mockIsNode(),
  assertNode: (feature: string) => {
    if (!mockIsNode()) throw new Error(`${feature} is not supported in the browser. Requires Node.js.`);
  },
}));

const DEBOUNCE_MS = 20;

const realSetTimeout = setTimeout;

/** A running watch whose events a test waits for. */
interface Watch {
  events: FileWatchEvent[];
  /** Resolves once `count` events arrived. */
  until(count: number): Promise<FileWatchEvent[]>;
  /** Waits long enough for an event that should not come to have come. */
  quiet(): Promise<FileWatchEvent[]>;
  /** Resolves once the newest watcher of `directory` reports a touch of it, and the look that follows finished. */
  listening(directory: string): Promise<void>;
  /** How many changes the watchers open when the watch started reported. */
  signals(): number;
  stop(): Promise<void>;
}

interface WatchingOptions {
  /** How many watchers to wait for: one per path, unless a path has no directory to watch yet. */
  watchers?: number;
  /** The test holds the timers with fake ones, so the watch looks only when the test runs them. */
  frozenClock?: boolean;
}

/** Waits on the real clock, also while a test holds the timers. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

/** Waits until a condition holds. */
async function untilTrue(condition: () => boolean, failure = 'condition not met in time'): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(failure);
    await pause(5);
  }
}

/** Writes a file without yielding to the event loop, so no look of the watch sees it half written. */
function writeWhole(file: string, content: string): void {
  fs.writeFileSync(file, content);
}

/** The watchers `fs.watch` returned, oldest first, each with the directory it watches. */
function watchersOpened(opened: jest.SpyInstance): Array<{ directory: string; watcher: fs.FSWatcher }> {
  return opened.mock.results.flatMap((result, call) =>
    result.type === 'return' ? [{ directory: String(opened.mock.calls[call][0]), watcher: result.value }] : [],
  );
}

/** Touches a directory, again every 100 ms, until `heard` says its watcher reported it. */
async function touchUntil(directory: string, heard: () => boolean): Promise<void> {
  let touchedAt = 0;
  const deadline = Date.now() + 5000;
  while (!heard()) {
    if (Date.now() > deadline) throw new Error(`the watcher of ${directory} reported no change`);
    if (Date.now() - touchedAt >= 100) {
      touchedAt = Date.now();
      const now = new Date();
      await fs.promises.utimes(directory, now, now);
    }
    await pause(5);
  }
}

/**
 * Starts a watch and collects what it yields. Resolves once it took its first look, its watchers listen, and the looks
 * that followed finished, so what a test does next is all the watch sees.
 */
async function watching(
  paths: string | string[],
  options: WatchFilesOptions = {},
  { watchers = Array.isArray(paths) ? paths.length : 1, frozenClock = false }: WatchingOptions = {},
): Promise<Watch> {
  const nodeFs = jest.requireActual<typeof import('fs')>('fs');
  const opened = jest.spyOn(nodeFs, 'watch');
  const looked = jest.spyOn(nodeFs.promises, 'stat');
  const listed = jest.spyOn(nodeFs.promises, 'readdir');
  const controller = new AbortController();
  const events: FileWatchEvent[] = [];
  const iterator = watchFiles(paths, { debounceMs: DEBOUNCE_MS, signal: controller.signal, ...options });
  const done = (async () => {
    for await (const event of iterator) events.push(event);
  })();

  const fileOperations = () => looked.mock.calls.length + listed.mock.calls.length;
  const untilLooksFinished = async () => {
    let operationsBefore = -1;
    while (operationsBefore !== fileOperations()) {
      operationsBefore = fileOperations();
      await Promise.allSettled([...looked.mock.results, ...listed.mock.results].map((result) => result.value));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const untilListening = async (watcher: fs.FSWatcher, directory: string) => {
    let looksWhenHeard: number | undefined;
    watcher.once('change', () => {
      looksWhenHeard = looked.mock.calls.length;
    });
    await touchUntil(directory, () => looksWhenHeard !== undefined);
    if (frozenClock) jest.runOnlyPendingTimers();
    await untilTrue(
      () => looked.mock.calls.length > Number(looksWhenHeard),
      `the watch did not look after ${directory}`,
    );
    await untilLooksFinished();
  };

  await untilTrue(() => looked.mock.calls.length > 0 && watchersOpened(opened).length >= watchers);
  for (const { watcher, directory } of watchersOpened(opened)) await untilListening(watcher, directory);
  await untilLooksFinished();
  let signalCount = 0;
  for (const { watcher } of watchersOpened(opened)) {
    watcher.on('change', () => {
      signalCount++;
    });
  }
  return {
    events,
    async until(count) {
      const deadline = Date.now() + 5000;
      while (events.length < count) {
        if (Date.now() > deadline) throw new Error(`${events.length} of ${count} events arrived`);
        await pause(10);
      }
      return events;
    },
    async quiet() {
      await pause(DEBOUNCE_MS + 150);
      return events;
    },
    async listening(directory) {
      const watchersOfDirectory = () => watchersOpened(opened).filter((opening) => opening.directory === directory);
      await untilTrue(() => watchersOfDirectory().length > 0, `no watcher of ${directory} opened`);
      const newest = watchersOfDirectory()[watchersOfDirectory().length - 1];
      await untilListening(newest.watcher, directory);
    },
    signals: () => signalCount,
    async stop() {
      controller.abort();
      await done;
    },
  };
}

/** An error the way `fs` throws it, with its code. */
function fsError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** Counts the watchers `fs.watch` opens and the ones that were closed. */
function countWatchers(): { opened: () => number; closed: () => number } {
  const nodeFs = jest.requireActual<typeof import('fs')>('fs');
  const openWatcher = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => fs.FSWatcher;
  const closes: jest.SpyInstance[] = [];
  jest.spyOn(nodeFs, 'watch').mockImplementation(((...args: unknown[]) => {
    const watcher = openWatcher(...args);
    closes.push(jest.spyOn(watcher, 'close'));
    return watcher;
  }) as never);
  return {
    opened: () => closes.length,
    closed: () => closes.filter((close) => close.mock.calls.length > 0).length,
  };
}

describe('watchFiles', () => {
  let root: string;
  let watch: Watch | undefined;

  beforeEach(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'watch-files-')));
    mockIsNode.mockReturnValue(true);
  });

  afterEach(async () => {
    await watch?.stop();
    watch = undefined;
    jest.useRealTimers();
    jest.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  describe('a directory', () => {
    it('yields add for a file created in it', async () => {
      watch = await watching(root);

      writeWhole(path.join(root, 'new.txt'), 'hello');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'new.txt') }]);
    });

    it('yields change for a file whose content changes', async () => {
      const file = path.join(root, 'notes.txt');
      await fs.promises.writeFile(file, 'one');
      watch = await watching(root);

      writeWhole(file, 'one and two');

      expect(await watch.until(1)).toEqual([{ type: 'change', path: file }]);
    });

    it('yields unlink for a file that is removed', async () => {
      const file = path.join(root, 'old.txt');
      await fs.promises.writeFile(file, 'bye');
      watch = await watching(root);

      await fs.promises.rm(file);

      expect(await watch.until(1)).toEqual([{ type: 'unlink', path: file }]);
    });

    it('does not yield the files that are there when the watch starts', async () => {
      await fs.promises.writeFile(path.join(root, 'already.txt'), 'here');

      watch = await watching(root);

      expect(await watch.quiet()).toEqual([]);
    });

    it('yields one change for several writes within the debounce time', async () => {
      const debounceMs = 150;
      const file = path.join(root, 'draft.txt');
      await fs.promises.writeFile(file, '1');
      jest.useFakeTimers({
        doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate'],
      });
      watch = await watching(root, { debounceMs }, { frozenClock: true });

      for (const content of ['12', '123', '1234']) {
        const signalsBefore = watch.signals();
        await fs.promises.writeFile(file, content);
        await untilTrue(() => watch?.signals() !== signalsBefore, 'the watcher did not report the write');
      }
      jest.advanceTimersByTime(debounceMs - 1);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1);

      expect(await watch.until(1)).toEqual([{ type: 'change', path: file }]);
    });

    it('leaves out its subdirectories and what they hold', async () => {
      watch = await watching(root);

      await fs.promises.mkdir(path.join(root, 'nested'));
      writeWhole(path.join(root, 'nested', 'deep.txt'), 'deep');
      writeWhole(path.join(root, 'top.txt'), 'top');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'top.txt') }]);
      expect(await watch.quiet()).toHaveLength(1);
    });

    it('leaves out a symlink that loops', async () => {
      await fs.promises.symlink('loop', path.join(root, 'loop'));
      watch = await watching(root);

      writeWhole(path.join(root, 'next.txt'), 'next');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'next.txt') }]);
    });

    it('yields only the kinds of event asked for', async () => {
      const file = path.join(root, 'kept.txt');
      await fs.promises.writeFile(file, 'kept');
      watch = await watching(root, { events: ['add'] });

      writeWhole(file, 'changed');
      await fs.promises.rm(file);
      writeWhole(path.join(root, 'fresh.txt'), 'fresh');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'fresh.txt') }]);
      expect(await watch.quiet()).toHaveLength(1);
    });

    it('yields unlink for its files when it is removed, and add again once it is back', async () => {
      const inbox = path.join(root, 'inbox');
      const file = path.join(inbox, 'mail.txt');
      await fs.promises.mkdir(inbox);
      await fs.promises.writeFile(file, 'mail');
      watch = await watching(inbox);

      await fs.promises.rm(inbox, { recursive: true });
      expect(await watch.until(1)).toEqual([{ type: 'unlink', path: file }]);

      const staging = path.join(root, 'staging');
      await fs.promises.mkdir(staging);
      await fs.promises.writeFile(path.join(staging, 'mail.txt'), 'more mail');
      await watch.listening(root);
      await fs.promises.rename(staging, inbox);

      expect((await watch.until(2))[1]).toEqual({ type: 'add', path: file });
      const nodeFs = jest.requireActual<typeof import('fs')>('fs');
      const inboxWatchers = () => jest.mocked(nodeFs.watch).mock.calls.filter(([at]) => at === inbox).length;
      await untilTrue(() => inboxWatchers() === 2);
    });
  });

  describe('a file', () => {
    it('yields its changes, its removal and its return, and nothing for its siblings', async () => {
      const file = path.join(root, 'config.json');
      await fs.promises.writeFile(file, '{}');
      watch = await watching(file);

      writeWhole(path.join(root, 'sibling.txt'), 'ignored');
      writeWhole(file, '{"a":1}');
      await watch.until(1);
      await fs.promises.rm(file);
      await watch.until(2);
      writeWhole(file, '{"b":2}');

      expect(await watch.until(3)).toEqual([
        { type: 'change', path: file },
        { type: 'unlink', path: file },
        { type: 'add', path: file },
      ]);
    });
  });

  describe('a path that does not exist yet', () => {
    it('is watched from the moment it appears as a file', async () => {
      const file = path.join(root, 'later.txt');
      watch = await watching(file);

      writeWhole(file, 'now');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: file }]);
    });

    it('is watched for its files from the moment it appears as a directory', async () => {
      const inbox = path.join(root, 'inbox');
      watch = await watching(inbox);

      await fs.promises.mkdir(inbox);
      await watch.listening(inbox);
      writeWhole(path.join(inbox, 'first.txt'), 'first');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(inbox, 'first.txt') }]);
    });

    it('yields a file written after it appeared as a directory and before its watcher opened', async () => {
      const inbox = path.join(root, 'inbox');
      const early = path.join(inbox, 'early.txt');
      const nodeFs = jest.requireActual<typeof import('fs')>('fs');
      const openWatcher = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => fs.FSWatcher;
      jest.spyOn(nodeFs, 'watch').mockImplementation(((...args: unknown[]) => {
        if (args[0] === inbox) writeWhole(early, 'early');
        return openWatcher(...args);
      }) as never);
      watch = await watching(inbox);

      await fs.promises.mkdir(inbox);

      expect(await watch.until(1)).toEqual([{ type: 'add', path: early }]);
    });

    it('is looked for again while its parent directory is missing too', async () => {
      const file = path.join(root, 'missing', 'deeper', 'file.txt');
      watch = await watching(file, {}, { watchers: 0 });

      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      writeWhole(file, 'found');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: file }]);
      expect(WATCH_FILES_RETRY_MS).toBe(500);
    });
  });

  it('watches several paths, relative ones from the working directory', async () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await fs.promises.mkdir(first);
    await fs.promises.mkdir(second);
    watch = await watching([path.relative(process.cwd(), first), second]);

    writeWhole(path.join(first, 'a.txt'), 'a');
    await watch.until(1);
    writeWhole(path.join(second, 'b.txt'), 'b');

    expect(await watch.until(2)).toEqual([
      { type: 'add', path: path.join(first, 'a.txt') },
      { type: 'add', path: path.join(second, 'b.txt') },
    ]);
  });

  describe('ending', () => {
    it('ends the iteration when the signal aborts, and closes its watchers', async () => {
      const watchers = countWatchers();
      const controller = new AbortController();
      const iterator = watchFiles(root, { signal: controller.signal });
      const next = iterator.next();
      await untilTrue(() => watchers.opened() === 1);

      controller.abort();

      expect(await next).toEqual({ done: true, value: undefined });
      expect(watchers.opened()).toBe(1);
      expect(watchers.closed()).toBe(1);
    });

    it('closes its watchers when the signal aborts while the consumer is still busy with an event', async () => {
      const watchers = countWatchers();
      const controller = new AbortController();
      const iterator = watchFiles(root, { debounceMs: DEBOUNCE_MS, signal: controller.signal });
      const first = iterator.next();
      await untilTrue(() => watchers.opened() === 1);
      writeWhole(path.join(root, 'busy.txt'), 'x');
      expect((await first).value).toEqual({ type: 'add', path: path.join(root, 'busy.txt') });

      controller.abort();
      const closedWhileBusy = watchers.closed();

      expect(closedWhileBusy).toBe(1);
      expect(await iterator.next()).toEqual({ done: true, value: undefined });
      expect(watchers.closed()).toBe(1);
    });

    it('yields nothing with a signal that is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const yielded: FileWatchEvent[] = [];
      for await (const event of watchFiles(root, { signal: controller.signal })) yielded.push(event);

      expect(yielded).toEqual([]);
    });

    it('closes its watchers when the loop is left', async () => {
      const watchers = countWatchers();
      const writingOnceWatched = (async () => {
        await untilTrue(() => watchers.opened() === 1);
        writeWhole(path.join(root, 'one.txt'), '1');
      })();

      for await (const event of watchFiles(root, { debounceMs: DEBOUNCE_MS })) {
        expect(event.type).toBe('add');
        break;
      }

      await writingOnceWatched;
      expect(watchers.opened()).toBe(1);
      expect(watchers.closed()).toBe(1);
    });

    it('stops looking for a missing path once the signal aborts', async () => {
      const looked = jest.spyOn(fs.promises, 'stat');
      watch = await watching(path.join(root, 'never', 'there.txt'), {}, { watchers: 0 });
      await watch.stop();
      watch = undefined;
      const looksAtStop = looked.mock.calls.length;

      await pause(WATCH_FILES_RETRY_MS + 100);

      expect(looked.mock.calls.length).toBe(looksAtStop);
    });
  });

  describe('a directory that goes away at the wrong moment', () => {
    it('is looked for again when it cannot be watched, and watched once it can', async () => {
      const nodeFs = jest.requireActual<typeof import('fs')>('fs');
      const openWatcher = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => fs.FSWatcher;
      let refusals = 1;
      jest.spyOn(nodeFs, 'watch').mockImplementation(((...args: unknown[]) => {
        if (refusals-- > 0) throw new Error('ENOENT: no such file or directory');
        return openWatcher(...args);
      }) as never);
      watch = await watching(root);

      writeWhole(path.join(root, 'late.txt'), 'late');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'late.txt') }]);
    });

    it('holds no files when it cannot be listed', async () => {
      const file = path.join(root, 'listed.txt');
      await fs.promises.writeFile(file, 'listed');
      watch = await watching(root);
      jest.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(fsError('ENOENT', 'no such file or directory'));

      writeWhole(path.join(root, 'trigger.txt'), 'trigger');

      expect(await watch.until(1)).toEqual([{ type: 'unlink', path: file }]);
    });

    it('opens a new watcher when its watcher fails, and ignores an error from a watcher it replaced', async () => {
      const nodeFs = jest.requireActual<typeof import('fs')>('fs');
      const openWatcher = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => fs.FSWatcher;
      const watchers: fs.FSWatcher[] = [];
      jest.spyOn(nodeFs, 'watch').mockImplementation(((...args: unknown[]) => {
        watchers.push(openWatcher(...args));
        return watchers[watchers.length - 1];
      }) as never);
      watch = await watching(root);

      watchers[0].close();
      watchers[0].emit('error', fsError('EPERM', 'operation not permitted'));
      await untilTrue(() => watchers.length === 2);
      await watch.listening(root);
      writeWhole(path.join(root, 'a.txt'), 'a');
      await watch.until(1);
      const closeNewer = jest.spyOn(watchers[1], 'close');
      watchers[0].emit('error', fsError('EPERM', 'operation not permitted'));
      await pause(DEBOUNCE_MS + 100);
      writeWhole(path.join(root, 'b.txt'), 'b');

      expect(await watch.until(2)).toEqual([
        { type: 'add', path: path.join(root, 'a.txt') },
        { type: 'add', path: path.join(root, 'b.txt') },
      ]);
      expect(closeNewer).not.toHaveBeenCalled();
      expect(watchers).toHaveLength(2);
    });

    it('looks again when its watcher reports an error', async () => {
      const nodeFs = jest.requireActual<typeof import('fs')>('fs');
      const openWatcher = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => fs.FSWatcher;
      const watchers: fs.FSWatcher[] = [];
      jest.spyOn(nodeFs, 'watch').mockImplementation(((...args: unknown[]) => {
        watchers.push(openWatcher(...args));
        return watchers[watchers.length - 1];
      }) as never);
      watch = await watching(root);
      const looked = jest.spyOn(fs.promises, 'stat');
      const looksBefore = looked.mock.calls.length;

      watchers[0].emit('error', new Error('EMFILE: too many open files'));
      await untilTrue(() => watchers.length === 2, 'the watch did not look again and open a new watcher');

      expect(looked.mock.calls.length).toBeGreaterThan(looksBefore);
      expect(watch.events).toEqual([]);
    });
  });

  describe('a directory that cannot be read for a moment', () => {
    it('keeps its files, and yields only what changed once it can be read again', async () => {
      const file = path.join(root, 'listed.txt');
      await fs.promises.writeFile(file, 'listed');
      watch = await watching(root);
      jest.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(fsError('EMFILE', 'too many open files'));

      writeWhole(path.join(root, 'trigger.txt'), 'trigger');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'trigger.txt') }]);
      expect(await watch.quiet()).toHaveLength(1);
    });

    it('keeps a file it cannot read as it was, leaves out a new one, and yields the others', async () => {
      const locked = path.join(root, 'locked.txt');
      const sealed = path.join(root, 'sealed.txt');
      await fs.promises.writeFile(locked, 'locked');
      const statPath = fs.promises.stat.bind(fs.promises);
      watch = await watching(root);
      jest
        .spyOn(fs.promises, 'stat')
        .mockImplementation(((target: fs.PathLike) =>
          target === locked || target === sealed
            ? Promise.reject(fsError('EACCES', 'permission denied'))
            : statPath(target)) as never);

      writeWhole(sealed, 'sealed');
      writeWhole(path.join(root, 'next.txt'), 'next');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'next.txt') }]);
      expect(await watch.quiet()).toHaveLength(1);
    });

    it('does not yield the files that are there when its first look fails', async () => {
      await fs.promises.writeFile(path.join(root, 'listed.txt'), 'listed');
      jest.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(fsError('EMFILE', 'too many open files'));
      watch = await watching(root);

      writeWhole(path.join(root, 'trigger.txt'), 'trigger');

      expect(await watch.until(1)).toEqual([{ type: 'add', path: path.join(root, 'trigger.txt') }]);
      expect(await watch.quiet()).toHaveLength(1);
    });
  });

  it('rejects outside Node.js', async () => {
    mockIsNode.mockReturnValue(false);

    await expect(watchFiles(root).next()).rejects.toThrow('watchFiles is not supported in the browser');
  });
});
