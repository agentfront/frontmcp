import { createRequestStore } from '../request-stores';
import { runWithPlatformContext, SharedRun, SharedTurns } from '../shared-run';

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

describe('SharedRun', () => {
  it('goes on after the request ended, outside the FrontMCP request, and tells the platform of no failure', async () => {
    const { ctx, kept } = platformRequest();
    const { runs, start } = work();
    const caller = createRequestStore<string>();
    const ranFor: Array<string | undefined> = [];
    const shared = new SharedRun<string>();

    const started = caller.run('ada', () =>
      shared.join(() => {
        ranFor.push(caller.getStore());
        return start();
      }, ctx),
    );

    expect(ranFor).toEqual([undefined]);
    expect(kept).toHaveLength(1);
    expect(await settledYet(kept[0])).toBe(false);
    runs[0].fail(new Error('down'));
    await expect(started).rejects.toThrow('down');
    await expect(kept[0]).resolves.toBeUndefined();
  });

  it('goes on with the request when waitUntil refuses the start, and says so once', async () => {
    const waitUntil = () => {
      throw new TypeError('Illegal invocation');
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const shared = new SharedRun<string>();
    const run = () => shared.join(async () => 'done', { waitUntil });

    await expect(run()).resolves.toBe('done');
    await expect(run()).resolves.toBe('done');

    expect(jest.getTimerCount()).toBe(0);
    expect(warn.mock.calls).toEqual([
      [
        expect.stringContaining("Pass the handler the Worker's own ctx"),
        expect.objectContaining({ message: 'Illegal invocation' }),
      ],
    ]);
    warn.mockRestore();
  });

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

    const both = Promise.all([shared.join(start, ctx), shared.join(start, ctx)]);
    await jest.advanceTimersByTimeAsync(600_000);

    expect(jest.getTimerCount()).toBe(0);
    expect(runs).toHaveLength(1);
    expect(kept).toHaveLength(1);
    runs[0].end('done');
    expect(await both).toEqual(['done', 'done']);
  });

  describe('in requests of an edge runtime', () => {
    const inRequest = <T>(join: (ctx: object) => T): T => join({});
    /** A request the platform ends while its start runs: neither the start nor a timer of it goes on. */
    const inRequestThatEnds = <T>(join: (ctx: object) => T): T => {
      jest.spyOn(globalThis, 'setInterval').mockReturnValueOnce({} as ReturnType<typeof setInterval>);
      return inRequest(join);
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
      const both = Promise.all([
        inRequest((ctx) => shared.join(start, ctx)),
        inRequest((ctx) => shared.join(start, ctx)),
      ]);

      await jest.advanceTimersByTimeAsync(600_000);

      expect(runs).toHaveLength(1);
      runs[0].end('done');
      expect(await both).toEqual(['done', 'done']);
    });

    it('is started again by one waiting request once its request ended, and the others join that run', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds((ctx) => shared.join(start, ctx));
      const waiting = Promise.all([
        inRequest((ctx) => shared.join(start, ctx)),
        inRequest((ctx) => shared.join(start, ctx)),
      ]);

      await jest.advanceTimersByTimeAsync(2_999);
      expect(runs).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(runs).toHaveLength(2);

      runs[1].end('second');
      expect(await waiting).toEqual(['second', 'second']);
    });

    it('is started again by a request that comes later', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds((ctx) => shared.join(start, ctx));
      await jest.advanceTimersByTimeAsync(60_000);

      const later = inRequest((ctx) => shared.join(start, ctx));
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

      const first = inRequest((ctx) => shared.join(blocks, ctx));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = inRequest((ctx) => shared.join(blocks, ctx));

      expect(await Promise.all([first, second])).toEqual(['done', 'done']);
      expect(starts).toBe(1);
    }, 20_000);

    it('tells every waiting request that the work failed, and starts it for the next one only', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      const failing = [inRequest((ctx) => shared.join(start, ctx)), inRequest((ctx) => shared.join(start, ctx))];

      runs[0].fail(new Error('down'));

      for (const failed of failing) await expect(failed).rejects.toThrow('down');
      expect(runs).toHaveLength(1);
      void inRequest((ctx) => shared.join(start, ctx));
      expect(runs).toHaveLength(2);
    });

    it('leaves a newer run alone when an older one ends', async () => {
      const { runs, start } = work();
      const shared = new SharedRun<string>();
      void inRequestThatEnds((ctx) => shared.join(start, ctx));
      void inRequest((ctx) => shared.join(start, ctx));
      await jest.advanceTimersByTimeAsync(3_000);

      runs[0].end('first');
      await jest.advanceTimersByTimeAsync(0);

      expect(shared.isRunning).toBe(true);
      const joined = inRequest((ctx) => shared.join(start, ctx));
      runs[1].end('second');
      await expect(joined).resolves.toBe('second');
      expect(runs).toHaveLength(2);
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
      const both = Promise.allSettled([
        inRequest((ctx) => shared.join(start, ctx)),
        inRequest((ctx) => shared.join(start, ctx)),
      ]);

      await jest.advanceTimersByTimeAsync(1_500);
      await both;

      expect(jest.getTimerCount()).toBe(0);
      expect(shared.isRunning).toBe(false);
    });

    it('keeps work going by the ctx of the request it is started in, also below other shared work', async () => {
      const { ctx, kept } = platformRequest();
      const inner = new SharedRun<string>();
      const outer = new SharedRun<string>();

      await runWithPlatformContext(ctx, () => outer.join(() => inner.join(async () => 'done')));

      expect(kept).toHaveLength(2);
    });

    it('takes turns in the order asked for, and waits for no work whose request ended', async () => {
      const turns = new SharedTurns();
      const done: string[] = [];
      jest.spyOn(globalThis, 'setInterval').mockReturnValueOnce({} as ReturnType<typeof setInterval>);
      runWithPlatformContext({}, () => void turns.run(() => new Promise(() => undefined)));
      const later = ['second', 'third'].map((name) =>
        runWithPlatformContext({}, () => turns.run(async () => done.push(name))),
      );

      await jest.advanceTimersByTimeAsync(2_999);
      expect(done).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await Promise.all(later);

      expect(done).toEqual(['second', 'third']);
    });
  });
});

describe('SharedTurns', () => {
  it('starts work once all work before it ended, failed or not', async () => {
    const turns = new SharedTurns();
    const { runs, start } = work();
    const first = turns.run(start);
    const second = turns.run(start);

    await jest.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(1);
    runs[0].fail(new Error('down'));
    await expect(first).rejects.toThrow('down');
    await jest.advanceTimersByTimeAsync(0);
    runs[1].end('second');

    await expect(second).resolves.toBe('second');
  });
});
