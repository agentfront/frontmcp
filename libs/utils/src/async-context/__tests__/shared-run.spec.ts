import {
  createRequestStore,
  runCancellable,
  runOutsideRequest,
  SharedRun,
  SharedRuns,
  startSharedWork,
  Turns,
} from '..';

const globals = globalThis as Record<string, unknown>;

/** Work that ends when the test says so, and how often it was started. */
function work() {
  const runs: Array<{ end: (result: string) => void; fail: (error: Error) => void }> = [];
  const start = () => new Promise<string>((end, fail) => runs.push({ end, fail }));
  return { runs, start };
}

/** A request on an edge runtime, with the platform's `waitUntil`. */
function platformRequest() {
  const kept: Array<Promise<unknown>> = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void kept.push(promise) };
  return { ctx, kept };
}

const settledYet = async (promise: Promise<unknown>) => {
  const pending = Symbol('pending');
  await jest.advanceTimersByTimeAsync(0);
  return (await Promise.race([promise, Promise.resolve(pending)])) !== pending;
};

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  delete globals['EdgeRuntime'];
  jest.useRealTimers();
});

describe('startSharedWork() in a request of an edge runtime', () => {
  beforeEach(() => {
    globals['EdgeRuntime'] = 'edge-runtime';
  });

  it('goes on after the request ended, also when it was started outside the FrontMCP request', async () => {
    const { ctx, kept } = platformRequest();
    const { runs, start } = work();
    const caller = createRequestStore<string>();

    const started = runCancellable(ctx, () => caller.run('ada', () => runOutsideRequest(() => startSharedWork(start))));

    expect(kept).toHaveLength(1);
    expect(await settledYet(kept[0])).toBe(false);
    runs[0].end('done');
    await expect(started).resolves.toBe('done');
    expect(await settledYet(kept[0])).toBe(true);
  });

  it('tells its failure to the request alone, not to the platform', async () => {
    const { ctx, kept } = platformRequest();
    const { runs, start } = work();

    const started = runCancellable(ctx, () => startSharedWork(start));
    runs[0].fail(new Error('down'));

    await expect(started).rejects.toThrow('down');
    await expect(kept[0]).resolves.toBeUndefined();
  });

  it('goes on with the request when waitUntil refuses the work', async () => {
    const waitUntil = () => {
      throw new TypeError('Illegal invocation');
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const shared = new SharedRun<string>();
    const run = () => runCancellable({ waitUntil }, () => shared.join(async () => 'done'));

    await expect(run()).resolves.toBe('done');
    await expect(run()).resolves.toBe('done');

    expect(jest.getTimerCount()).toBe(0);
    // Said once, with its cause
    expect(warn.mock.calls).toEqual([
      [
        expect.stringContaining("Pass the handler the Worker's own ctx"),
        expect.objectContaining({ message: 'Illegal invocation' }),
      ],
    ]);
    warn.mockRestore();
  });

  it('runs without a platform that offers waitUntil', async () => {
    await expect(runCancellable({}, () => startSharedWork(async () => 'done'))).resolves.toBe('done');
    await expect(runCancellable(undefined, () => startSharedWork(async () => 'done'))).resolves.toBe('done');
  });
});

describe('SharedRun', () => {
  it('starts work once for those that ask while it runs, and again after it ended', async () => {
    const { runs, start } = work();
    const shared = new SharedRun<string>();

    const both = Promise.all([shared.join(start), shared.join(start)]);
    expect(shared.isRunning).toBe(true);
    runs[0].end('first');
    expect(await both).toEqual(['first', 'first']);
    expect(shared.isRunning).toBe(false);

    const failing = [shared.join(start), shared.join(start)];
    runs[1].fail(new Error('down'));
    for (const failed of failing) await expect(failed).rejects.toThrow('down');

    const last = shared.join(start);
    runs[2].end('last');
    await expect(last).resolves.toBe('last');
    expect(runs).toHaveLength(3);
  });

  it('waits for as long as the work takes where no platform ends it, and sets no timer', async () => {
    const { ctx, kept } = platformRequest();
    const { runs, start } = work();
    const shared = new SharedRun<string>();

    const both = Promise.all([
      runCancellable(ctx, () => shared.join(start)),
      runCancellable(ctx, () => shared.join(start)),
    ]);
    await jest.advanceTimersByTimeAsync(600_000);

    expect(jest.getTimerCount()).toBe(0);
    expect(runs).toHaveLength(1);
    expect(kept).toEqual([]);
    runs[0].end('done');
    expect(await both).toEqual(['done', 'done']);
  });

  describe('in requests of an edge runtime', () => {
    const inRequest = <T>(fn: () => T): T => runCancellable(platformRequest().ctx, fn);
    /** A request the platform ends while its work runs: neither the work nor a timer of it goes on. */
    const inRequestThatEnds = <T>(fn: () => T): T => {
      jest.spyOn(globalThis, 'setInterval').mockReturnValueOnce({} as ReturnType<typeof setInterval>);
      return inRequest(fn);
    };

    beforeEach(() => {
      globals['EdgeRuntime'] = 'edge-runtime';
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('waits for as long as the work takes while the request that started it lives', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      const both = Promise.all([inRequest(() => shared.join(start)), inRequest(() => shared.join(start))]);

      await jest.advanceTimersByTimeAsync(600_000);

      expect(runs).toHaveLength(1);
      runs[0].end('done');
      expect(await both).toEqual(['done', 'done']);
    });

    it('is started again by one waiting request once its request ended, and the others join that run', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      const waiting = Promise.all([inRequest(() => shared.join(start)), inRequest(() => shared.join(start))]);

      await jest.advanceTimersByTimeAsync(2_999);
      expect(runs).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(runs).toHaveLength(2);

      runs[1].end('second');
      expect(await waiting).toEqual(['second', 'second']);
    });

    it('gives a request that came later the outcome of the run started in its place, also when that is over', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      const earlier = inRequest(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(1_500);
      const later = inRequest(() => shared.join(start));
      const laterOver = inRequest(() => shared.over());
      await jest.advanceTimersByTimeAsync(1_500);
      expect(runs).toHaveLength(2);

      runs[1].end('second');
      await expect(earlier).resolves.toBe('second');
      await jest.advanceTimersByTimeAsync(1_500);

      await expect(later).resolves.toBe('second');
      await expect(laterOver).resolves.toBe(true);
      expect(runs).toHaveLength(2);
      expect(shared.isRunning).toBe(false);
    });

    it('gives a request that came later the failure of the run started in its place', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      const earlier = inRequest(() => shared.join(start)).catch((error: Error) => error.message);
      await jest.advanceTimersByTimeAsync(1_500);
      const later = inRequest(() => shared.join(start)).catch((error: Error) => error.message);
      await jest.advanceTimersByTimeAsync(1_500);

      runs[1].fail(new Error('down'));
      await jest.advanceTimersByTimeAsync(1_500);

      expect(await Promise.all([earlier, later])).toEqual(['down', 'down']);
      expect(runs).toHaveLength(2);
    });

    it('starts the work once more for a request that waits, when only over() noticed the end', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      const over = inRequest(() => shared.over());
      await jest.advanceTimersByTimeAsync(1_500);
      const waiting = inRequest(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(1_500);
      await expect(over).resolves.toBe(false);
      expect(runs).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(1_500);

      expect(runs).toHaveLength(2);
      runs[1].end('second');
      await expect(waiting).resolves.toBe('second');
    });

    it('is started again by a request that comes later', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(60_000);

      const later = inRequest(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(3_000);

      expect(runs).toHaveLength(2);
      runs[1].end('second');
      await expect(later).resolves.toBe('second');
    });

    it('starts nothing again while the work itself keeps every timer from running', async () => {
      jest.useRealTimers();
      let starts = 0;
      const shared = new SharedRun<string>();
      const blocks = async () => {
        starts++;
        // The next look at the beats is due before the next beat
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        const until = performance.now() + 4_000;
        while (performance.now() < until);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return 'done';
      };

      const first = inRequest(() => shared.join(blocks));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = inRequest(() => shared.join(blocks));

      expect(await Promise.all([first, second])).toEqual(['done', 'done']);
      expect(starts).toBe(1);
    }, 20_000);

    it('tells every waiting request that the work failed, and starts it for the next one only', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      const failing = [inRequest(() => shared.join(start)), inRequest(() => shared.join(start))];

      runs[0].fail(new Error('down'));

      for (const failed of failing) await expect(failed).rejects.toThrow('down');
      expect(runs).toHaveLength(1);
      void inRequest(() => shared.join(start));
      expect(runs).toHaveLength(2);
    });

    it('leaves a newer run alone when an older one ends', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));
      void inRequest(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(3_000);

      runs[0].end('first');
      await jest.advanceTimersByTimeAsync(0);

      expect(shared.isRunning).toBe(true);
      const joined = inRequest(() => shared.join(start));
      runs[1].end('second');
      await expect(joined).resolves.toBe('second');
      expect(runs).toHaveLength(2);
    });

    it('keeps the result that is ready first', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>({ keepsResult: true });
      const first = inRequestThatEnds(() => shared.join(start));
      const second = inRequest(() => shared.join(start));
      await jest.advanceTimersByTimeAsync(3_000);

      runs[1].end('kept');
      await expect(second).resolves.toBe('kept');
      runs[0].end('late');

      await expect(first).resolves.toBe('kept');
      await expect(inRequest(() => shared.join(start))).resolves.toBe('kept');
    });

    it('is not over when its request ended, and can be started again then', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds(() => shared.join(start));

      const over = inRequest(() => shared.over());
      await jest.advanceTimersByTimeAsync(3_000);

      await expect(over).resolves.toBe(false);
      expect(shared.isRunning).toBe(false);
      void inRequest(() => shared.join(start));
      expect(runs).toHaveLength(2);
    });

    it('is handed to the platform when it runs in the request that asks for it', async () => {
      const { ctx, kept } = platformRequest();
      const { runs, start } = work();

      const own = runCancellable(ctx, () => new SharedRun<string>({ inRequest: true }).join(start));

      expect(kept).toHaveLength(1);
      runs[0].end('done');
      await expect(own).resolves.toBe('done');
    });

    it('passes over a turn whose request ended, and still waits for the one before it', async () => {
      const { runs, start } = work();
      const turns = new Turns();
      const first = inRequest(() => turns.take('ada', start));
      void inRequestThatEnds(() => turns.take('ada', start));
      const third = inRequest(() => turns.take('ada', async () => 'third'));
      const settled = jest.fn();
      void third.then(settled);

      await jest.advanceTimersByTimeAsync(60_000);
      expect(settled).not.toHaveBeenCalled();

      runs[0].end('first');
      await expect(first).resolves.toBe('first');
      await expect(third).resolves.toBe('third');
    });

    it('passes over several turns whose requests ended in the time that one takes', async () => {
      const turns = new Turns();
      const never = () => new Promise<never>(() => undefined);
      for (let turn = 0; turn < 5; turn++) void inRequestThatEnds(() => turns.take('ada', never));
      const settled = jest.fn();
      void inRequest(() => turns.take('ada', async () => 'next')).then(settled);

      await jest.advanceTimersByTimeAsync(2_999);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith('next');
    });

    it.each<[string, () => Promise<string>]>([
      ['succeeds', async () => 'done'],
      ['fails later', () => new Promise((_resolve, reject) => setTimeout(reject, 1_500, new Error('down')))],
      [
        'fails before it waits for anything',
        () => {
          throw new Error('down');
        },
      ],
    ])('leaves no timer when the work %s', async (_how, start) => {
      const shared = new SharedRun<string>();
      const both = Promise.allSettled([inRequest(() => shared.join(start)), inRequest(() => shared.join(start))]);

      await jest.advanceTimersByTimeAsync(1_500);
      await both;

      expect(jest.getTimerCount()).toBe(0);
      expect(shared.isRunning).toBe(false);
    });
  });
});

describe('SharedRun options', () => {
  it('keeps the first result when it is told to, and no failure', async () => {
    const { runs, start } = work();
    const shared = new SharedRun<string>({ keepsResult: true });

    const failing = shared.join(start);
    runs[0].fail(new Error('down'));
    await expect(failing).rejects.toThrow('down');
    expect(shared.isStarted).toBe(false);

    const first = shared.join(start);
    expect(shared.isStarted).toBe(true);
    runs[1].end('kept');
    await expect(first).resolves.toBe('kept');

    await expect(shared.join(start)).resolves.toBe('kept');
    expect([shared.isRunning, shared.isStarted]).toEqual([false, true]);
    expect(runs).toHaveLength(2);
  });

  it('starts the work outside every request, or in the one that asks for it', async () => {
    const caller = createRequestStore<string>();
    const read = async () => caller.getStore();

    await expect(caller.run('ada', () => new SharedRun().join(read))).resolves.toBeUndefined();
    await expect(caller.run('ada', () => new SharedRun({ inRequest: true }).join(read))).resolves.toBe('ada');
  });

  it('says when the run in progress is over, however it ended', async () => {
    const { runs, start } = work();
    const shared = new SharedRun<string>();
    await expect(shared.over()).resolves.toBe(false);

    for (const settle of ['end', 'fail'] as const) {
      const run = shared.join(start);
      const over = shared.over();
      expect(await settledYet(over)).toBe(false);
      if (settle === 'end') runs[0].end('done');
      else runs[1].fail(new Error('down'));
      await run.catch(() => undefined);
      await expect(over).resolves.toBe(true);
    }
  });
});

describe('SharedRuns', () => {
  it('runs work once for each key, and forgets a key when its work ends', async () => {
    const { runs, start } = work();
    const shared = new SharedRuns<string>();

    const answers = Promise.all([shared.join('ada', start), shared.join('ada', start), shared.join('bob', start)]);
    expect(runs).toHaveLength(2);
    expect([shared.has('ada'), shared.has('bob'), shared.has('eve')]).toEqual([true, true, false]);
    runs[0].end("ada's");
    runs[1].end("bob's");

    expect(await answers).toEqual(["ada's", "ada's", "bob's"]);
    expect([shared.has('ada'), shared.has('bob')]).toEqual([false, false]);
  });

  it('leaves the work of a key alone that was started after clear()', async () => {
    const { runs, start } = work();
    const shared = new SharedRuns<string>();
    const before = shared.join('ada', start);
    shared.clear();
    const after = shared.join('ada', start);

    runs[0].end('before');
    await expect(before).resolves.toBe('before');

    expect(shared.has('ada')).toBe(true);
    runs[1].end('after');
    await expect(after).resolves.toBe('after');
  });
});

describe('Turns', () => {
  it('runs the work of a key one at a time, in the order it came, also after a failure', async () => {
    const { runs, start } = work();
    const turns = new Turns();
    const [first, second, third] = [turns.take('ada', start), turns.take('ada', start), turns.take('ada', start)];
    const other = turns.take('bob', start);
    await jest.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(2);

    runs[0].fail(new Error('down'));
    await expect(first).rejects.toThrow('down');
    await jest.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(3);
    runs[2].end('second');
    await expect(second).resolves.toBe('second');
    await jest.advanceTimersByTimeAsync(0);
    runs[3].end('third');
    await expect(third).resolves.toBe('third');

    runs[1].end('other');
    await expect(other).resolves.toBe('other');
    expect([jest.getTimerCount(), turns['last'].size]).toEqual([0, 0]);
  });

  it('runs each turn in the request that asks for it', async () => {
    const caller = createRequestStore<string>();
    const turns = new Turns();
    const read = async () => caller.getStore();

    const both = Promise.all(['ada', 'bob'].map((name) => caller.run(name, () => turns.take('row', read))));

    await expect(both).resolves.toEqual(['ada', 'bob']);
  });
});
