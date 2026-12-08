/**
 * A streamed answer's closing stages run once its stream ends: drained, failed, or returned early. An early return
 * (the client left) runs them before the source is told to stop, since an async generator answers `return()` only
 * once a pending read settles.
 */
import 'reflect-metadata';

import { closeWhenStreamEnds } from '../flow.instance';

/** A source whose second read waits until the test releases it. */
function stalledSource() {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  async function* frames(): AsyncGenerator<string> {
    yield 'first';
    await released;
    yield 'second';
  }
  return { frames: frames(), release };
}

describe('closeWhenStreamEnds', () => {
  it('closes once when the stream is drained', async () => {
    const close = jest.fn(async () => undefined);
    async function* two(): AsyncGenerator<string> {
      yield 'a';
      yield 'b';
    }
    const iterator = closeWhenStreamEnds(two(), close)[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.next();
    await iterator.next();
    await iterator.next();

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes on an early return while a read is pending, before the source stops, and only once', async () => {
    const source = stalledSource();
    const close = jest.fn(async () => undefined);
    const iterator = closeWhenStreamEnds(source.frames, close)[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();

    const returning = iterator.return?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(close).toHaveBeenCalledTimes(1);

    source.release();
    await pending;
    await returning;
    await iterator.next();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('settles an early return at once while a read is pending, and stops the source when that read settles', async () => {
    const source = stalledSource();
    const close = jest.fn(async () => undefined);
    const iterator = closeWhenStreamEnds(source.frames, close)[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();

    const settled = await Promise.race([
      iterator.return?.().then(() => 'returned'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 50)),
    ]);

    expect(settled).toBe('returned');
    expect(close).toHaveBeenCalledTimes(1);
    source.release();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await source.frames.next()).toEqual({ value: undefined, done: true });
  });

  it('closes once when the source fails', async () => {
    async function* failing(): AsyncGenerator<string> {
      await Promise.resolve();
      throw new Error('read failed');
    }
    const close = jest.fn(async () => undefined);
    const iterator = closeWhenStreamEnds(failing(), close)[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toThrow('read failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
