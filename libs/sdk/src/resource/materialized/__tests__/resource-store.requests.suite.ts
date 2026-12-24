/**
 * Whose request the code given to a resource store runs in, on Node's AsyncLocalStorage and on the browser async
 * context: a listener's is the one that subscribed, whoever writes. What every caller shares, the storage and the values
 * a producer computes, is opened and computed outside all of them.
 */
import {
  createRequestStore,
  createStorage,
  getAsyncContextMode,
  runOutsideRequest,
  runRequestExclusive,
  runSharedWork,
} from '@frontmcp/utils';

import { waitFor } from '../../../__test-utils__/helpers/async.helpers';
import { FrontMcpContextStorage } from '../../../context';
import { resourceStore, type ResourceStore } from '../resource-store';

/** Which request code runs in; `undefined` outside every request. */
const request = createRequestStore<string>();
/** Where the server runs, which work that every caller shares keeps from the request that starts it. */
const region = createRequestStore<string>({ sharedPart: (name) => name });
const opened = createStorage as jest.MockedFunction<typeof createStorage>;

export function describeResourceStoreRequests(runtime: string): void {
  describe(`a resource store and the requests that use it (${runtime})`, () => {
    let store: ResourceStore;
    const inRequest = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      runRequestExclusive(() => request.run(name, fn));

    beforeEach(() => {
      store = resourceStore({ coalesceMs: 0 });
    });

    afterEach(() => store.close());

    it('calls a listener of a key in the request that subscribed', async () => {
      const board = store.key<number>('board', { initial: 0 });
      const calledIn: Array<[number, string | undefined]> = [];
      await inRequest('first', async () => {
        board.subscribe(({ value }) => calledIn.push([value, request.getStore()]));
      });
      await inRequest('second', async () => {
        board.subscribe(({ value }) => calledIn.push([value, request.getStore()]));
      });
      board.subscribe(({ value }) => calledIn.push([value, request.getStore()]));
      await board.get();
      await new Promise((resolve) => setTimeout(resolve, 10));

      await inRequest('writer', async () => {
        await board.set(1);
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      await waitFor(() => calledIn.length === 3, { interval: 5 });

      expect(calledIn).toEqual([
        [1, 'first'],
        [1, 'second'],
        [1, undefined],
      ]);
    });

    it('calls a listener of a topic in the request that subscribed', async () => {
      const calledIn: Array<string | undefined> = [];
      await inRequest('reader', async () => {
        store.subscribe('orders', () => calledIn.push(request.getStore()));
      });
      store.subscribe('orders', () => calledIn.push(request.getStore()));
      await store.connect();

      await inRequest('writer', () => store.publish('orders'));
      await waitFor(() => calledIn.length === 2, { interval: 5 });

      expect(calledIn).toEqual(['reader', undefined]);
      await store.close();
    });

    it('calls a function that requests subscribe to a topic once for each of them', async () => {
      const contexts = new FrontMcpContextStorage();
      const calledIn: string[] = [];
      const onOrder = () => void calledIn.push(contexts.getStore()?.sessionId ?? 'none');
      const subscribeIn = (sessionId: string) =>
        runRequestExclusive(() =>
          contexts.run({ sessionId, scopeId: 'shop' }, () => [1, 2, 3].map(() => store.subscribe('orders', onOrder))),
        );
      const published = async (): Promise<string[]> => {
        calledIn.length = 0;
        await store.publish('orders');
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [...calledIn].sort();
      };
      await subscribeIn('first');
      const [stopSecond] = await subscribeIn('second');
      const [stopOutside] = [1, 2].map(() => store.subscribe('orders', onOrder));
      await store.connect();

      expect(await published()).toEqual(['first', 'none', 'second']);

      stopSecond();
      stopOutside();

      expect(await published()).toEqual(['first']);
    });

    it('calls a function that work every caller shares subscribes to a topic once', async () => {
      const contexts = new FrontMcpContextStorage();
      const onOrder = jest.fn();
      const request = { scopeId: 'shop', platformEnv: { REGION: 'eu' } };
      for (const sessionId of ['first', 'second']) {
        await runRequestExclusive(() =>
          contexts.run({ sessionId, ...request }, () => runSharedWork(() => store.subscribe('orders', onOrder))),
        );
      }
      await store.connect();

      await store.publish('orders');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(onOrder).toHaveBeenCalledTimes(1);
    });

    it('lets a request wait for the listener it subscribed', async () => {
      const board = store.key<number>('board', { initial: 0 });

      const value = await inRequest('reader', async () => {
        const next = new Promise<number>((resolve) => board.subscribe((snapshot) => resolve(snapshot.value)));
        await new Promise((resolve) => setTimeout(resolve, 10));
        await board.set(7);
        return next;
      });

      expect(value).toBe(7);
    });

    it('computes a value outside the request that reads it first', async () => {
      const computedIn: Array<string | undefined> = [];
      const board = store.key('board', { produce: () => computedIn.push(request.getStore()) });

      await inRequest('reader', async () => {
        await Promise.all([
          board.get(),
          // Goes on beside the producer, as itself
          (async () => {
            expect(request.getStore()).toBe('reader');
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(request.getStore()).toBe('reader');
          })(),
        ]);
        expect(request.getStore()).toBe('reader');
      });

      expect(computedIn).toEqual([undefined]);
    });

    it('lets a producer run a request of its own, which ends in the request that reads the value', async () => {
      const board = store.key('board', {
        produce: () =>
          request.run('service', async () => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            return request.getStore();
          }),
      });

      const [value, after] = await inRequest('reader', async () => [(await board.get()).value, request.getStore()]);

      expect([value, after]).toEqual(['service', 'reader']);
    });

    it('computes a value again outside the request that marked it, which can wait for it', async () => {
      const computedIn: Array<string | undefined> = [];
      const sales = store.key('sales', { produce: () => computedIn.push(request.getStore()), minIntervalMs: 0 });
      await sales.get();

      const value = await inRequest('writer', async () => {
        const next = new Promise<number>((resolve) => sales.subscribe((snapshot) => resolve(snapshot.value)));
        await new Promise((resolve) => setTimeout(resolve, 10));
        sales.markDirty();
        return next;
      });

      expect(value).toBe(2);
      expect(computedIn).toEqual([undefined, undefined]);
    });

    it('reports a failed computation outside the request that read the value', async () => {
      const reportedIn: Array<string | undefined> = [];
      const failing = resourceStore({ coalesceMs: 0, onError: () => reportedIn.push(request.getStore()) });
      const board = failing.key('board', { produce: () => Promise.reject(new Error('no database')) });

      const read = inRequest('reader', () => board.get());

      await expect(read).rejects.toThrow('no database');
      await waitFor(() => reportedIn.length === 1, { interval: 5 });
      if (getAsyncContextMode() === 'native') expect(reportedIn).toEqual([undefined]);
      await failing.close();
    });

    it('opens its storage outside the request that uses it first', async () => {
      const openedIn: Array<string | undefined> = [];
      const open = opened.getMockImplementation();
      opened.mockImplementationOnce(async (config) => {
        openedIn.push(request.getStore(), region.getStore());
        return (open as typeof createStorage)(config);
      });

      await inRequest('first', () => region.run('eu', () => store.key<number>('board').set(1)));

      expect(openedIn).toEqual([undefined, getAsyncContextMode() === 'native' ? 'eu' : undefined]);
      expect(runOutsideRequest(() => request.getStore())).toBeUndefined();
    });
  });
}
