import { AsyncLocalStorage as NodeStorage } from 'node:async_hooks';

type AsyncContextModule = typeof import('..');

/** TC39 `AsyncContext`, as a runtime that has it provides it. */
const asyncContext = {
  Variable: class<T> {
    private readonly storage = new NodeStorage<T>();
    run<R>(value: T, fn: (...args: unknown[]) => R, ...args: unknown[]): R {
      return this.storage.run(value, fn, ...args);
    }
    get(): T | undefined {
      return this.storage.getStore();
    }
  },
};

/** The module as `runtime` resolves `#async-context`, with stores and turns of its own. */
function load(runtime: string): AsyncContextModule {
  const file = runtime === 'node' ? '../node-async-context' : '../browser-async-context';
  let loaded: AsyncContextModule | undefined;
  if (runtime === 'browser with AsyncContext') Object.assign(globalThis, { AsyncContext: asyncContext });
  jest.isolateModules(() => {
    jest.doMock('#async-context', () => jest.requireActual(file));
    loaded = jest.requireActual<AsyncContextModule>('..');
  });
  if (!loaded) throw new Error('module did not load');
  return loaded;
}

const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  delete (globalThis as { AsyncContext?: unknown }).AsyncContext;
  jest.restoreAllMocks();
});

describe.each(['node', 'browser', 'browser with AsyncContext'])('request stores (%s)', (runtime) => {
  let api: AsyncContextModule;

  beforeEach(() => {
    api = load(runtime);
  });

  /** Two registered stores, one of a module and one of an object, and what both hold. */
  function stores() {
    const caller = api.createRequestStore<string>();
    const session = api.createRequestStore<string>({ perObject: true });
    return {
      caller,
      session,
      as: <R>(name: string, fn: () => R): R => caller.run(name, () => session.run(`${name}-session`, fn)),
      held: () => [caller.getStore(), session.getStore()],
    };
  }

  it('leaves every registered store, and only those', () => {
    const { as, held } = stores();
    const applications = new api.AsyncLocalStorage<string>();

    applications.run('application', () =>
      as('reader', () => {
        api.runOutsideRequest(() => {
          expect(held()).toEqual([undefined, undefined]);
          expect(applications.getStore()).toBe('application');
        });
        expect(held()).toEqual(['reader', 'reader-session']);
      }),
    );
  });

  it('stays outside across awaits, and comes back to the request after them', async () => {
    const { as, held } = stores();

    await as('reader', async () => {
      const outside = await api.runOutsideRequest(async () => {
        const before = held();
        await tick();
        return [before, held()];
      });
      expect(outside).toEqual([
        [undefined, undefined],
        [undefined, undefined],
      ]);
      expect(held()).toEqual(['reader', 'reader-session']);
    });
  });

  it('starts shared work outside the request, which goes on beside it and can wait for it', async () => {
    const { as, held } = stores();
    const outside = [undefined, undefined];
    const native = api.getAsyncContextMode() === 'native';

    await api.runRequestExclusive(() =>
      as('reader', async () => {
        const shared = api.startSharedWork(async () => {
          const before = held();
          await tick();
          return [before, held()];
        });
        expect(held()).toEqual(['reader', 'reader-session']);

        // Without native async context, the work reads the running request after its first `await`
        expect(await shared).toEqual([outside, native ? outside : ['reader', 'reader-session']]);
        expect(held()).toEqual(['reader', 'reader-session']);
      }),
    );
  });

  it('keeps for shared work the part of a value that a store shares, with native async context', async () => {
    const native = api.getAsyncContextMode() === 'native';
    const sharedPart = ({ region }: { region?: string }) => (region ? { region } : undefined);
    const request = api.createRequestStore<{ caller?: string; region?: string }>({ sharedPart });
    const { caller } = stores();
    const seen: unknown[] = [];
    const work = async () => void seen.push(request.getStore(), caller.getStore());

    await caller.run('reader', () =>
      request.run({ caller: 'reader', region: 'eu' }, async () => {
        await api.startSharedWork(work);
        await api.runSharedWork(work);
        api.runOutsideRequest(() => seen.push(request.getStore()));
      }),
    );
    await request.run({ caller: 'reader' }, () => api.startSharedWork(work));

    const shared = [native ? { region: 'eu' } : undefined, undefined];
    expect(seen).toEqual([...shared, ...shared, undefined, undefined, undefined]);
  });

  it('runs shared work outside the request until it ends', async () => {
    const { as, held } = stores();

    await as('reader', async () => {
      const seen = await api.runSharedWork(async () => {
        const before = held();
        await tick();
        return [before, held()];
      });
      expect(seen).toEqual([
        [undefined, undefined],
        [undefined, undefined],
      ]);
      expect(held()).toEqual(['reader', 'reader-session']);
    });
  });

  it('lets shared work run a request of its own first, and the request that waits for it go on as itself', async () => {
    const { as, caller, held } = stores();
    const reader = ['reader', 'reader-session'];
    const inService = async () => {
      await tick();
      return held();
    };

    await api.runRequestExclusive(() =>
      as('reader', async () => {
        expect(await api.startSharedWork(() => as('service', inService))).toEqual(['service', 'service-session']);
        expect(held()).toEqual(reader);

        // Sets one of the stores only, and goes on after that request
        const work = async () => [await caller.run('service', inService), await inService()];
        expect(await api.startSharedWork(work)).toEqual([
          ['service', undefined],
          [undefined, undefined],
        ]);
        expect(held()).toEqual(reader);

        const failing = async () => {
          await tick();
          throw new Error('closed');
        };
        await expect(api.startSharedWork(() => as('service', failing))).rejects.toThrow('closed');
        expect(held()).toEqual(reader);
      }),
    );
    expect(held()).toEqual([undefined, undefined]);
  });

  it('hands on the failure of shared work, at once and later', async () => {
    const closed = () => {
      throw new Error('closed');
    };

    expect(() => api.startSharedWork(closed)).toThrow('closed');
    await expect(api.startSharedWork(async () => closed())).rejects.toThrow('closed');
  });

  it('enters a captured request again, from another request and from outside', async () => {
    const { as, held } = stores();
    const reader = as('reader', () => api.captureRequest());

    expect(reader.run(held)).toEqual(['reader', 'reader-session']);
    await as('publisher', async () => {
      const seen = await reader.run(async () => {
        await tick();
        return held();
      });
      expect(seen).toEqual(['reader', 'reader-session']);
      expect(held()).toEqual(['publisher', 'publisher-session']);
    });
    await expect(reader.start(held)).resolves.toEqual(['reader', 'reader-session']);
  });

  it('unsets on entry what was unset when the request was captured', () => {
    const { caller, session, held } = stores();
    const reader = caller.run('reader', () => api.captureRequest());

    session.run('publisher-session', () => {
      expect(reader.run(held)).toEqual(['reader', undefined]);
    });
  });

  it('unsets on entry a store made after the request was captured', () => {
    const reader = stores().as('reader', () => api.captureRequest());
    const later = api.createRequestStore<string>();

    later.run('publisher', () => {
      expect(reader.run(() => later.getStore())).toBeUndefined();
    });
  });

  it('captured outside a request, runs its work outside every request', () => {
    const { as, held } = stores();
    const nobody = api.captureRequest();

    as('publisher', () => {
      expect(nobody.run(held)).toEqual([undefined, undefined]);
      expect(held()).toEqual(['publisher', 'publisher-session']);
    });
  });

  it('nests captured requests', () => {
    const { as, held } = stores();
    const reader = as('reader', () => api.captureRequest());
    const readerAgain = reader.run(() => api.captureRequest());
    const publisher = as('publisher', () => api.captureRequest());

    publisher.run(() => {
      expect(readerAgain.run(held)).toEqual(['reader', 'reader-session']);
      expect(held()).toEqual(['publisher', 'publisher-session']);
    });
  });

  it('gives back the values, promises and errors of the work', async () => {
    const { as } = stores();
    const reader = as('reader', () => api.captureRequest());
    const failure = new Error('failed');
    const value = { id: 1 };

    await as('publisher', async () => {
      for (const run of [api.runOutsideRequest, reader.run]) {
        expect(run(() => value)).toBe(value);
        await expect(run(async () => value)).resolves.toBe(value);
        expect(() =>
          run(() => {
            throw failure;
          }),
        ).toThrow(failure);
        await expect(run(() => Promise.reject(failure))).rejects.toBe(failure);
      }
    });
    for (const start of [api.startOutsideRequest, reader.start]) {
      await expect(start(() => value)).resolves.toBe(value);
      await expect(
        start(() => {
          throw failure;
        }),
      ).rejects.toBe(failure);
    }
  });

  it('starts work outside every request that no request awaits', async () => {
    const { as, held } = stores();
    let started: Promise<unknown> | undefined;

    await as('reader', async () => {
      started = api.startOutsideRequest(async () => {
        await tick();
        return held();
      });
    });

    await expect(started).resolves.toEqual([undefined, undefined]);
  });

  it('starts async work without awaiting it, in a function that returns nothing', async () => {
    const { as, held } = stores();
    let work!: Promise<unknown>;

    await as('reader', async () => {
      api.runOutsideRequest(() => {
        work = (async () => {
          const seen = held();
          await tick();
          return seen;
        })();
      });
      expect(held()).toEqual(['reader', 'reader-session']);
    });

    await expect(work).resolves.toEqual([undefined, undefined]);
  });

  it('runs work for each item, and fails with the first error', async () => {
    const seen: string[] = [];
    await api.runEach(new Set(['a', 'b']), async (item) => {
      seen.push(item);
    });
    expect(seen).toEqual(['a', 'b']);

    await expect(api.runEach(['a', 'b'], (item) => Promise.reject(new Error(item)))).rejects.toThrow('a');
  });

  describe('a store that belongs to one object', () => {
    const { WeakRef: OriginalWeakRef } = globalThis;

    afterEach(() => {
      globalThis.WeakRef = OriginalWeakRef;
    });

    it('is left out once its object unregistered it', () => {
      const { as, held, session } = stores();
      session.unregister();

      as('reader', () => {
        expect(api.runOutsideRequest(held)).toEqual([undefined, 'reader-session']);
      });
    });

    it('is kept by a runtime without WeakRef until its object unregisters it', () => {
      delete (globalThis as { WeakRef?: unknown }).WeakRef;
      const { as, held, session } = stores();

      as('reader', () => {
        expect(api.runOutsideRequest(held)).toEqual([undefined, undefined]);
        session.unregister();
        expect(api.runOutsideRequest(held)).toEqual([undefined, 'reader-session']);
      });
    });

    it('is forgotten once it was collected', () => {
      const lookups: string[] = [];
      const collected = new Set<object>();
      globalThis.WeakRef = class {
        constructor(private readonly target: object) {}
        deref() {
          lookups.push('deref');
          return collected.has(this.target) ? undefined : this.target;
        }
      } as unknown as WeakRefConstructor;
      const { caller, session } = stores();

      api.runOutsideRequest(() => undefined);
      expect(lookups).toHaveLength(1);
      collected.add(session);
      expect(caller.run('reader', () => api.runOutsideRequest(() => caller.getStore()))).toBeUndefined();
      expect(lookups).toHaveLength(2);
      api.runOutsideRequest(() => undefined);
      expect(lookups).toHaveLength(2);
    });
  });
});

describe.each(['node', 'browser with AsyncContext'])('request stores with native async context (%s)', (runtime) => {
  it('calls the work of start at once, and the work for each item at the same time', async () => {
    const api = load(runtime);
    const events: string[] = [];

    const started = api.captureRequest().start(() => events.push('started'));
    events.push('after start');
    await started;
    await api.runEach(['a', 'b'], async (item) => {
      events.push(`${item} begins`);
      await tick();
      events.push(`${item} ends`);
    });

    expect(events).toEqual(['started', 'after start', 'a begins', 'b begins', 'a ends', 'b ends']);
  });
});

describe('request stores without native async context', () => {
  let api: AsyncContextModule;

  beforeEach(() => {
    api = load('browser');
  });

  it('gives work entered with start turns of its own, one after another', async () => {
    const caller = api.createRequestStore<string>();
    const events: string[] = [];
    const work = (name: string, ms: number) => async () => {
      events.push(`${name} begins as ${caller.getStore()}`);
      await tick(ms);
      events.push(`${name} ends as ${caller.getStore()}`);
    };

    let started: Promise<void>[] = [];
    await api.runRequestExclusive(() =>
      caller.run('publisher', async () => {
        const publisher = api.captureRequest();
        started = [publisher.start(work('first', 10)), api.startOutsideRequest(work('second', 1))];
        await tick(5);
        events.push(`request ends as ${caller.getStore()}`);
      }),
    );
    await Promise.all(started);

    expect(events).toEqual([
      'request ends as publisher',
      'first begins as publisher',
      'first ends as publisher',
      'second begins as undefined',
      'second ends as undefined',
    ]);
  });

  it('runs the work for each item one after another, and stops at the first failure', async () => {
    const caller = api.createRequestStore<string>();
    const events: string[] = [];

    await caller.run('publisher', () =>
      api.runEach(['a', 'b'], (item) =>
        caller.run(item, async () => {
          events.push(`${item} begins`);
          await tick();
          events.push(`${item} ends as ${caller.getStore()}`);
        }),
      ),
    );
    const failing = api.runEach(['c', 'd'], async (item) => {
      events.push(item);
      throw new Error(item);
    });

    await expect(failing).rejects.toThrow('c');
    expect(events).toEqual(['a begins', 'a ends as a', 'b begins', 'b ends as b', 'c']);
  });

  it('leaves a request in which runs of a store overlapped, and never answers with one of their values', async () => {
    const caller = api.createRequestStore<string>();
    const surface = api.createRequestStore<string>();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    let captured = api.captureRequest();
    await api.runRequestExclusive(async () => {
      const slow = caller.run('slow', () => tick(20)).catch((error: unknown) => error);
      const fast = caller.run('fast', () => tick(5)).catch((error: unknown) => error);
      const slower = caller.run('slower', () => tick(30)).catch((error: unknown) => error);
      await fast;
      expect(() => caller.getStore()).toThrow(api.AsyncContextOverlapError);

      surface.run('mcp', () => {
        expect(api.runOutsideRequest(() => surface.getStore())).toBeUndefined();
        expect(() => api.runOutsideRequest(() => caller.getStore())).toThrow(api.AsyncContextOverlapError);
        captured = api.captureRequest();
      });
      await Promise.all([slow, slower]);
    });

    const seen = await captured.start(() => [caller.getStore(), surface.getStore()]);
    expect(seen).toEqual([undefined, 'mcp']);
  });

  it('leaves an open run of a store alone while the store refuses to answer', async () => {
    const caller = api.createRequestStore<string>();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let slow: Promise<string> | undefined;

    await api.runRequestExclusive(async () => {
      const fast = caller.run('fast', () => tick(5)).catch((error: unknown) => error);
      slow = caller.run('slow', () => tick(15)).then(() => 'done');
      await fast;
      // Still running when the slow run ends
      await api.runOutsideRequest(() => tick(30));
    });

    await expect(slow).resolves.toBe('done');
  });
});
