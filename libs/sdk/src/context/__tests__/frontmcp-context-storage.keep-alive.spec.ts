/** `keepRequestAlive()`: work of a request goes to the platform's `waitUntil` of that request, and of no other. */
import { AsyncLocalStorage } from 'node:async_hooks';

import { runOutsideRequest, startSharedWork } from '@frontmcp/utils';

import { type ScopeEntry } from '../../common';
import { ServerRequestTokens } from '../../common/tokens';
import { FrontMcpContextStorage, keepRequestAlive } from '../frontmcp-context-storage';
import { followUpRequest, ownRequest } from '../request-owner';

const storage = new FrontMcpContextStorage();
const scope = { id: 'root', providers: { get: () => storage } } as unknown as ScopeEntry;

/** A platform's `ctx`, whose `waitUntil` needs its own `this`, as a Worker's does. */
class PlatformContext {
  readonly kept: Array<Promise<unknown>> = [];

  waitUntil(work: Promise<unknown>): void {
    this.kept.push(work);
  }
}

function requestOf(sessionId: string, ctx?: object, env?: object) {
  return {
    headers: { 'mcp-session-id': sessionId },
    [ServerRequestTokens.webCtx]: ctx,
    [ServerRequestTokens.webEnv]: env,
  };
}

async function inRequest<T>(ctx: object | undefined, work: () => T | Promise<T>, sessionId = 'session'): Promise<T> {
  return storage.runForHttpRequest(requestOf(sessionId, ctx, { NAME: 'worker' }), scope.id, work);
}

describe('keepRequestAlive', () => {
  it('hands work of a request to the waitUntil of its platform, also further down in the request', async () => {
    const ctx = new PlatformContext();
    const work = Promise.resolve('done');

    await inRequest(ctx, async () => {
      await Promise.resolve();
      keepRequestAlive(work);
    });

    expect(ctx.kept).toHaveLength(1);
    await expect(ctx.kept[0]).resolves.toBe('done');
  });

  it('keeps the work of two requests at once apart, and each runs on as its own caller', async () => {
    const [first, second] = [new PlatformContext(), new PlatformContext()];
    const callers: Array<string | undefined> = [];
    let answered: () => void = () => undefined;
    const bothAnswered = new Promise<void>((resolve) => (answered = resolve));
    const handle = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      const late = bothAnswered.then(() => callers.push(storage.getStore()?.sessionId));
      keepRequestAlive(late);
    };

    await Promise.all([inRequest(first, handle, 'session-a'), inRequest(second, handle, 'session-b')]);
    answered();
    await Promise.all([...first.kept, ...second.kept]);

    expect([first.kept.length, second.kept.length]).toEqual([1, 1]);
    expect(callers).toEqual(['session-a', 'session-b']);
  });

  it.each([
    ['a request made for somebody else', (work: () => void) => ownRequest(scope, {}).run(work)],
    ['later work of the caller', (work: () => void) => followUpRequest(scope).run(work)],
    ['work every caller shares', (work: () => void) => startSharedWork(async () => work())],
    ['work outside every request', (work: () => void) => runOutsideRequest(work)],
  ])('does nothing in %s, which may outlast the request', async (_label, enter) => {
    const ctx = new PlatformContext();
    let entered = false;

    await inRequest(ctx, () =>
      enter(() => {
        entered = true;
        keepRequestAlive(Promise.resolve());
      }),
    );

    expect(entered).toBe(true);
    expect(ctx.kept).toHaveLength(0);
  });

  it('does nothing outside a request, and in one whose platform has no waitUntil', async () => {
    const work = Promise.resolve();

    expect(() => keepRequestAlive(work)).not.toThrow();
    await inRequest(undefined, () => keepRequestAlive(work));
    await inRequest({ remoteAddr: { hostname: '203.0.113.7' } }, () => keepRequestAlive(work));
  });

  it('gives the platform a promise that never rejects, logs nothing, and leaves the failure to who awaits it', async () => {
    const ctx = new PlatformContext();
    const logged = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(console, level).mockReturnValue());
    const work = Promise.reject(new Error('whsec_of-a-callback'));

    await inRequest(ctx, () => keepRequestAlive(work));

    await expect(ctx.kept[0]).resolves.toBeUndefined();
    await expect(work).rejects.toThrow('whsec_of-a-callback');
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('is not on the context that tools and hooks see', async () => {
    const context = await inRequest(new PlatformContext(), () => storage.getStoreOrThrow());

    expect('waitUntil' in context).toBe(false);
    expect(Object.values(context).some((value) => value instanceof PlatformContext)).toBe(false);
  });

  describe('on Vercel', () => {
    const VERCEL_CONTEXT = Symbol.for('@vercel/request-context');
    const running = new AsyncLocalStorage<PlatformContext>();
    const platform = globalThis as Record<PropertyKey, unknown>;

    beforeEach(() => (platform[VERCEL_CONTEXT] = { get: () => running.getStore() }));
    afterEach(() => delete platform[VERCEL_CONTEXT]);

    it('hands the work of each request to Vercel, when the host passed no waitUntil', async () => {
      const [first, second] = [new PlatformContext(), new PlatformContext()];
      const handle = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return keepRequestAlive(Promise.resolve());
      };

      const taken = await Promise.all([
        running.run(first, () => inRequest(undefined, handle, 'session-a')),
        running.run(second, () => inRequest({ remoteAddr: '127.0.0.1' }, handle, 'session-b')),
      ]);

      expect(taken).toEqual([true, true]);
      expect([first.kept.length, second.kept.length]).toEqual([1, 1]);
    });

    it('prefers the waitUntil the host passed', async () => {
      const [passed, vercel] = [new PlatformContext(), new PlatformContext()];

      await running.run(vercel, () => inRequest(passed, () => keepRequestAlive(Promise.resolve())));

      expect([passed.kept.length, vercel.kept.length]).toEqual([1, 0]);
    });

    it.each([
      ['no request of Vercel is running', { get: () => undefined }],
      ['the platform offers something else', {}],
    ])('takes no work when %s', async (_name, holder) => {
      platform[VERCEL_CONTEXT] = holder;

      expect(await inRequest(undefined, () => keepRequestAlive(Promise.resolve()))).toBe(false);
    });
  });
});
