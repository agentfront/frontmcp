import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { canonicalJson, createStorage, sha256Hex, type RootStorage } from '@frontmcp/utils';

import { idempotencyOptionsSchema } from '../../../common/metadata/idempotency.metadata';
import {
  IdempotencyKeyConflictError,
  IdempotencyKeyInProgressError,
  IdempotencyLimitError,
  IdempotencyResultNotKeptError,
} from '../../../errors/idempotency.errors';
import { idempotencyLimitsOf } from '../idempotency-bounds';
import { IdempotencyLedger, type IdempotentCall } from '../idempotency-ledger';

const call = (overrides: Partial<IdempotentCall> = {}): IdempotentCall => ({
  tool: 'payments:charge',
  owner: 'user:alice',
  key: 'order-17',
  arguments: { amount: 40, currency: 'EUR' },
  ttlSeconds: 60,
  leaseSeconds: 30,
  ...overrides,
});

setFlagsFromString('--expose_gc');
const collectGarbage = runInNewContext('gc') as () => void;

function usedHeap(): number {
  collectGarbage();
  return process.memoryUsage().heapUsed;
}

describe('IdempotencyLedger', () => {
  let storage: RootStorage;

  beforeEach(async () => {
    storage = await createStorage({ type: 'memory' });
  });

  afterEach(async () => {
    await storage.disconnect();
  });

  /** The keys of the records, without their leases and what the ledger counts for each caller. */
  async function recordKeys(): Promise<string[]> {
    return (await storage.keys('*')).filter((key) => /^[0-9a-f]{64}$/.test(key));
  }

  it('claims a new key, then replays the stored result for the same key and arguments', async () => {
    const ledger = new IdempotencyLedger(storage);
    const first = await ledger.claim(call());
    expect(first.replay).toBe(false);
    if (first.replay) return;
    await first.complete({ chargeId: 'ch_1' });

    const repeat = await ledger.claim(call({ arguments: { currency: 'EUR', amount: 40 } }));

    expect(repeat).toEqual({ replay: true, output: { chargeId: 'ch_1' } });
  });

  it('replays across ledgers that share one store, as two server instances do', async () => {
    const first = await new IdempotencyLedger(storage).claim(call());
    if (first.replay) throw new Error('expected a claim');
    await first.complete({ chargeId: 'ch_1' });

    const repeat = await new IdempotencyLedger(storage).claim(call());

    expect(repeat).toEqual({ replay: true, output: { chargeId: 'ch_1' } });
  });

  it('refuses the same key with other arguments as a conflict', async () => {
    const ledger = new IdempotencyLedger(storage);
    const first = await ledger.claim(call());
    if (first.replay) throw new Error('expected a claim');
    await first.complete({ chargeId: 'ch_1' });

    await expect(ledger.claim(call({ arguments: { amount: 41, currency: 'EUR' } }))).rejects.toBeInstanceOf(
      IdempotencyKeyConflictError,
    );
  });

  it('hands a checkpoint to one repeat, which holds the key until it keeps the result', async () => {
    const resumable = (output: unknown) => typeof output === 'object' && output !== null && 'awaitingInput' in output;
    const ledger = new IdempotencyLedger(storage);
    const first = await ledger.claim(call({ resumable }));
    if (first.replay) throw new Error('expected a claim');
    await first.complete({ awaitingInput: { executed: { output: { chargeId: 'ch_1' } } } });

    const resumed = await ledger.claim(call({ resumable }));
    if (resumed.replay) throw new Error('expected the checkpoint to be resumed');
    expect(resumed.resumed).toEqual({ awaitingInput: { executed: { output: { chargeId: 'ch_1' } } } });
    await expect(ledger.claim(call({ resumable }))).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
    await expect(ledger.claim(call({ resumable, arguments: { amount: 1 } }))).rejects.toBeInstanceOf(
      IdempotencyKeyConflictError,
    );
    await resumed.complete({ chargeId: 'ch_1', receipt: 'r_1' });

    await expect(ledger.claim(call({ resumable }))).resolves.toEqual({
      replay: true,
      output: { chargeId: 'ch_1', receipt: 'r_1' },
    });
  });

  it('refuses a repeat while the first call still runs', async () => {
    const ledger = new IdempotencyLedger(storage);
    await ledger.claim(call());

    await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
  });

  it('frees a released key, so a failed call can be sent again', async () => {
    const ledger = new IdempotencyLedger(storage);
    const first = await ledger.claim(call());
    if (first.replay) throw new Error('expected a claim');
    await first.release();

    const again = await ledger.claim(call());

    expect(again.replay).toBe(false);
  });

  it('keeps keys apart per owner and per tool', async () => {
    const ledger = new IdempotencyLedger(storage);
    const first = await ledger.claim(call());
    if (first.replay) throw new Error('expected a claim');
    await first.complete({ chargeId: 'ch_1' });

    expect((await ledger.claim(call({ owner: 'user:bob' }))).replay).toBe(false);
    expect((await ledger.claim(call({ tool: 'payments:refund' }))).replay).toBe(false);
  });

  it('ends a stored result after its ttl', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const ledger = new IdempotencyLedger(storage);
      const first = await ledger.claim(call({ ttlSeconds: 1 }));
      if (first.replay) throw new Error('expected a claim');
      await first.complete({ chargeId: 'ch_1' });

      jest.advanceTimersByTime(1_500);

      expect((await ledger.claim(call())).replay).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('while a call runs', () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('renews its lease, so a call that runs past the lease keeps its key', async () => {
      const ledger = new IdempotencyLedger(storage);
      const first = await ledger.claim(call({ leaseSeconds: 3 }));
      if (first.replay) throw new Error('expected a claim');

      await jest.advanceTimersByTimeAsync(10_000);

      await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
      await first.complete({ chargeId: 'ch_1' });
      expect(await ledger.claim(call())).toEqual({ replay: true, output: { chargeId: 'ch_1' } });
    });

    it('holds the key of a timed-out call until it stops running, then until its lease ends', async () => {
      const ledger = new IdempotencyLedger(storage);
      const first = await ledger.claim(call({ leaseSeconds: 3 }));
      if (first.replay) throw new Error('expected a claim');
      let stop!: () => void;
      first.holdWhile(new Promise<void>((resolve) => (stop = resolve)));

      await jest.advanceTimersByTimeAsync(10_000);
      await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);

      stop();
      await jest.advanceTimersByTimeAsync(4_000);
      expect((await ledger.claim(call())).replay).toBe(false);
    });

    it('keeps a late result from replacing the claim of a call that took the key after the lease ended', async () => {
      const ledger = new IdempotencyLedger(storage);
      const late = await ledger.claim(call({ leaseSeconds: 3 }));
      if (late.replay) throw new Error('expected a claim');
      const [leaseKey] = (await storage.keys('*')).filter((key) => key.endsWith(':lease'));
      await storage.delete(leaseKey);
      const current = await ledger.claim(call());
      if (current.replay) throw new Error('expected a claim');

      await expect(late.complete({ chargeId: 'ch_late' })).rejects.toThrow();
      await late.release();

      await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
      await current.complete({ chargeId: 'ch_2' });
      expect(await ledger.claim(call())).toEqual({ replay: true, output: { chargeId: 'ch_2' } });
    });
  });

  describe('when the server holding a call stops', () => {
    /** Drop the lease of every running call, as its end does once the server that renewed it stopped. */
    async function dropLeases(): Promise<void> {
      for (const key of await storage.keys('*')) if (key.endsWith(':lease')) await storage.delete(key);
    }

    const claimed = async (ledger: IdempotencyLedger, overrides: Partial<IdempotentCall> = {}) => {
      const claim = await ledger.claim(call(overrides));
      if (claim.replay) throw new Error('expected a claim');
      return claim;
    };

    it('hands a repeat after the lease ended the checkpoint the call kept, without running it again', async () => {
      const dead = await claimed(new IdempotencyLedger(storage));
      expect(await dead.checkpoint({ executed: { output: { chargeId: 'ch_1' } } })).toBe(true);
      await dropLeases();

      const taker = await claimed(new IdempotencyLedger(storage));

      expect(taker.takenOver).toEqual({ checkpoint: { executed: { output: { chargeId: 'ch_1' } } } });
      await taker.complete({ chargeId: 'ch_1', receipt: true });
      expect(await new IdempotencyLedger(storage).claim(call())).toEqual({
        replay: true,
        output: { chargeId: 'ch_1', receipt: true },
      });
    });

    it('hands a repeat the call without a checkpoint when the server stopped before execute() returned', async () => {
      await claimed(new IdempotencyLedger(storage));
      await dropLeases();

      const taker = await claimed(new IdempotencyLedger(storage));

      expect(taker.takenOver).toEqual({ checkpoint: undefined });
    });

    it('hands on a long checkpoint, and says of one over maxResultBytes that there was one', async () => {
      const ledger = new IdempotencyLedger(storage, { ...idempotencyLimitsOf(undefined), maxResultBytes: 16 * 1024 });
      const long = { executed: { output: 'x'.repeat(10_000) } };
      for (const [key, checkpoint] of Object.entries({ long, tooLong: { executed: { output: 'x'.repeat(20_000) } } })) {
        expect(await (await claimed(ledger, { key })).checkpoint(checkpoint)).toBe(true);
      }

      for (let repeat = 0; repeat < 2; repeat++) {
        await dropLeases();
        expect((await claimed(ledger, { key: 'long' })).takenOver).toEqual({ checkpoint: long });
        expect((await claimed(ledger, { key: 'tooLong' })).takenOver).toEqual({ notKept: true });
      }
    });

    it('refuses a repeat while the holder keeps its lease', async () => {
      const holder = await claimed(new IdempotencyLedger(storage));
      await holder.checkpoint({ executed: { output: 1 } });

      await expect(new IdempotencyLedger(storage).claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
    });

    it('lets exactly one of two repeats take over a call whose lease ended', async () => {
      const dead = await claimed(new IdempotencyLedger(storage));
      await dead.checkpoint({ executed: { output: 1 } });
      await dropLeases();

      const repeats = await Promise.allSettled(
        [new IdempotencyLedger(storage), new IdempotencyLedger(storage)].map((ledger) => ledger.claim(call())),
      );

      const won = repeats.filter((repeat) => repeat.status === 'fulfilled');
      const lost = repeats.filter((repeat) => repeat.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(IdempotencyKeyInProgressError);
    });

    it('keeps the result of the call that took over, not that of a holder that lost its lease', async () => {
      const paused = await claimed(new IdempotencyLedger(storage));
      await paused.checkpoint({ executed: { output: 1 } });
      await dropLeases();
      const taker = await claimed(new IdempotencyLedger(storage));

      expect(await paused.checkpoint({ executed: { output: 2 } })).toBe(false);
      await expect(paused.complete({ late: true })).rejects.toThrow(/claimed again/);
      await taker.complete({ resumed: true });

      expect(await new IdempotencyLedger(storage).claim(call())).toEqual({ replay: true, output: { resumed: true } });
    });

    it('takes the lease before the record, so a claim stopped between the two leaves a key that frees with the lease', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const ledger = new IdempotencyLedger(storage);
        await storage.set(`${await recordKeyOf(ledger)}:lease`, 'stopped-claim', { ttlSeconds: 3 });

        await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
        await jest.advanceTimersByTimeAsync(4_000);

        const fresh = await claimed(ledger);
        expect(fresh.takenOver).toBeUndefined();
        expect(fresh.resumed).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    it('replays a result kept just before the server stopped, though its lease was never freed', async () => {
      const ledger = new IdempotencyLedger(storage);
      const first = await claimed(ledger);
      await first.complete({ chargeId: 'ch_1' });
      await storage.set(`${(await recordKeys())[0]}:lease`, 'stale', { ttlSeconds: 30 });

      expect(await ledger.claim(call())).toEqual({ replay: true, output: { chargeId: 'ch_1' } });
    });

    it('keeps a call running from a record written before leases had keys of their own until that record ends', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const ledger = new IdempotencyLedger(storage);
        const fresh = await claimed(ledger);
        await fresh.release();
        const legacy = JSON.stringify({ state: 'running', claim: 'old', argumentsHash: hashOfArguments() });
        await storage.set(await recordKeyOf(ledger), legacy, { ttlSeconds: 3 });

        await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
        await jest.advanceTimersByTimeAsync(4_000);

        const after = await claimed(ledger);
        expect(after.takenOver).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    function hashOfArguments(): string {
      return sha256Hex(canonicalJson(call().arguments));
    }
  });

  /** Lets time pass for what reads the clock, without running timers. */
  function wait(minutes: number): void {
    const now = Date.now() + minutes * 60_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
  }

  async function finish(ledger: IdempotencyLedger, key: string, output: unknown, by: Partial<IdempotentCall> = {}) {
    const claim = await ledger.claim(call({ key, ttlSeconds: 86_400, ...by }));
    if (claim.replay) throw new Error(`expected a claim for ${key}`);
    return claim.complete(output);
  }

  describe('the limits of one caller', () => {
    const limits = {
      ...idempotencyLimitsOf(undefined),
      maxKeysPerCaller: 3,
      maxBytesPerCaller: 64 * 1024,
      maxResultBytes: 16 * 1024,
    };
    const limited = () => new IdempotencyLedger(storage, limits);
    afterEach(() => jest.restoreAllMocks());

    it('refuses one more key than maxKeysPerCaller while they are recent, and does not claim it', async () => {
      const ledger = limited();
      await finish(ledger, 'bob-1', 'b', { owner: 'user:bob' });
      for (const key of ['1', '2', '3']) await finish(ledger, key, { key });

      const more = ledger.claim(call({ key: '4' }));
      await expect(more).rejects.toBeInstanceOf(IdempotencyLimitError);
      await expect(more).rejects.toMatchObject({ code: 'IDEMPOTENCY_LIMIT_REACHED', statusCode: 429 });
      expect(await recordKeys()).toHaveLength(4);
      for (const key of ['1', '2', '3']) {
        expect(await ledger.claim(call({ key }))).toEqual({ replay: true, output: { key } });
      }
    });

    it('forgets the oldest key that finished ten minutes ago past maxKeysPerCaller, for that caller alone', async () => {
      const ledger = limited();
      await finish(ledger, 'bob-1', 'b', { owner: 'user:bob' });
      for (const key of ['1', '2', '3']) await finish(ledger, key, { key });
      wait(11);
      await finish(ledger, '4', '4');

      expect(await recordKeys()).toHaveLength(4);
      expect(await ledger.claim(call({ key: 'bob-1', owner: 'user:bob' }))).toEqual({ replay: true, output: 'b' });
      expect(await ledger.claim(call({ key: '2' }))).toEqual({ replay: true, output: { key: '2' } });
      expect((await ledger.claim(call({ key: '1' }))).replay).toBe(false);
    });

    it('counts ten minutes from the end of a call', async () => {
      const ledger = limited();
      const slow = await ledger.claim(call({ key: 'slow', ttlSeconds: 86_400, leaseSeconds: 86_400 }));
      if (slow.replay) throw new Error('expected a claim');
      for (const key of ['1', '2']) await finish(ledger, key, key);
      wait(11);
      await slow.complete('slow');
      for (const key of ['3', '4']) await finish(ledger, key, key);

      await expect(ledger.claim(call({ key: '5' }))).rejects.toBeInstanceOf(IdempotencyLimitError);
      expect(await ledger.claim(call({ key: 'slow' }))).toEqual({ replay: true, output: 'slow' });
    });

    it('takes no place for a call that failed', async () => {
      const ledger = limited();
      await finish(ledger, 'first', 'kept');
      for (let i = 0; i < 2; i++) {
        const claim = await ledger.claim(call({ key: `failed-${i}` }));
        if (!claim.replay) await claim.release();
      }

      expect(await recordKeys()).toHaveLength(1);
      expect(await ledger.claim(call({ key: 'first' }))).toEqual({ replay: true, output: 'kept' });
    });

    it('gives no newer key the place of a call that still runs', async () => {
      const ledger = limited();
      const slow = await ledger.claim(call({ key: 'slow', ttlSeconds: 86_400, leaseSeconds: 86_400 }));
      if (slow.replay) throw new Error('expected a claim');
      wait(11);
      for (const key of ['1', '2']) await finish(ledger, key, key);
      await expect(ledger.claim(call({ key: '3' }))).rejects.toBeInstanceOf(IdempotencyLimitError);

      expect(await slow.complete('late')).toBe(true);
      expect(await ledger.claim(call({ key: 'slow' }))).toEqual({ replay: true, output: 'late' });
    });

    it('replays a result of several parts, with characters outside ASCII', async () => {
      const ledger = limited();
      const output = { text: 'é😀'.repeat(800) };
      expect(await finish(ledger, 'long', output)).toBe(true);

      expect(await ledger.claim(call({ key: 'long' }))).toEqual({ replay: true, output });
    });

    it('keeps a part of a long result without the rest of its text', async () => {
      const mebibyte = 1024 * 1024;
      const ledger = new IdempotencyLedger(
        storage,
        idempotencyLimitsOf({ maxResultBytes: 16 * mebibyte, maxBytesPerCaller: 64 * mebibyte }),
      );
      expect(await finish(ledger, 'long', 'x'.repeat(16 * mebibyte - 2))).toBe(true);
      const [lastPart, ...otherParts] = await storage.keys('part:*');
      await storage.mdelete(otherParts);

      const withPart = usedHeap();
      await storage.delete(lastPart);
      expect(withPart - usedHeap()).toBeLessThan(4 * mebibyte);
    });

    it('remembers the key of a result larger than maxResultBytes, and answers a repeat that it is not kept', async () => {
      const ledger = limited();
      expect(await finish(ledger, 'large', 'x'.repeat(17 * 1024))).toBe(false);

      const repeat = ledger.claim(call({ key: 'large' }));
      await expect(repeat).rejects.toBeInstanceOf(IdempotencyResultNotKeptError);
      await expect(repeat).rejects.toMatchObject({ code: 'IDEMPOTENCY_RESULT_NOT_KEPT', statusCode: 409 });
      await expect(ledger.claim(call({ key: 'large', arguments: {} }))).rejects.toBeInstanceOf(
        IdempotencyKeyConflictError,
      );
    });

    it('keeps maxBytesPerCaller of results in steps of 4096 bytes, and remembers the keys of the oldest', async () => {
      const ledger = new IdempotencyLedger(storage, { ...limits, maxKeysPerCaller: 100 });
      const keys = Array.from({ length: 17 }, (_, i) => `key-${i}`);
      for (const key of keys.slice(0, 16)) await finish(ledger, key, `${key}${'x'.repeat(4000)}`);
      for (const key of keys.slice(0, 16)) expect((await ledger.claim(call({ key }))).replay).toBe(true);
      await finish(ledger, keys[16], 'x'.repeat(4000));

      await expect(ledger.claim(call({ key: keys[0] }))).rejects.toBeInstanceOf(IdempotencyResultNotKeptError);
      for (const key of keys.slice(1)) expect((await ledger.claim(call({ key }))).replay).toBe(true);
    });

    it('keeps a result of up to 1024 bytes as long as its key', async () => {
      const ledger = new IdempotencyLedger(storage, { ...limits, maxKeysPerCaller: 100 });
      for (let i = 0; i < 50; i++) await finish(ledger, `key-${i}`, 'x'.repeat(1000));
      await finish(ledger, 'longer', 'x'.repeat(16_000));

      for (let i = 0; i < 50; i++) expect((await ledger.claim(call({ key: `key-${i}` }))).replay).toBe(true);
    });

    it('gives the record of a call taken over, written without a place, a place of its own', async () => {
      const ledger = limited();
      const key = await recordKeyOf(ledger);
      const argumentsHash = sha256Hex(canonicalJson(call().arguments));
      const held = { state: 'running', claim: 'old', argumentsHash, leased: true, checkpoint: 'output' };
      await storage.set(key, JSON.stringify(held), { ttlSeconds: 60 });

      const taken = await ledger.claim(call());
      if (taken.replay) throw new Error('expected a claim');
      expect(taken.takenOver).toEqual({ checkpoint: 'output' });
      expect(await taken.complete('done')).toBe(true);
      expect(JSON.parse((await storage.get(key)) as string)).toMatchObject({
        state: 'done',
        places: { shared: expect.stringMatching(/^signed-in:key:/), own: expect.stringMatching(/^caller:.*:key:/) },
      });
    });
  });

  describe('the limits of the ledger', () => {
    const limits = {
      maxKeys: 8,
      maxBytes: 128 * 1024,
      maxKeysPerCaller: 2,
      maxBytesPerCaller: 64 * 1024,
      maxResultBytes: 16 * 1024,
    };
    const limited = () => new IdempotencyLedger(storage, { ...limits, maxKeysPerCaller: 100 });
    afterEach(() => jest.restoreAllMocks());

    const by = (id: string, isAnonymous = true) => ({ owner: id, caller: { id, isAnonymous } });

    it('remembers maxKeys keys, half of them for callers without a sign-in, whatever their sessions', async () => {
      const ledger = new IdempotencyLedger(storage, limits);
      await finish(ledger, 'of-alice', 'a', by('user:alice', false));
      for (let i = 0; i < 4; i++) await finish(ledger, 'key', i, by(`session:${i}`));

      const more = ledger.claim(call({ key: 'key', ...by('session:5') }));
      await expect(more).rejects.toMatchObject({ code: 'IDEMPOTENCY_LIMIT_REACHED', limit: 'maxKeys' });
      expect(await recordKeys()).toHaveLength(5);
      wait(11);
      for (let i = 10; i < 30; i++) {
        await finish(ledger, 'key', i, by(`session:${i}`));
        wait(4);
      }

      expect(await recordKeys()).toHaveLength(5);
      const repeat = await ledger.claim(call({ key: 'of-alice', ...by('user:alice', false) }));
      expect(repeat).toEqual({ replay: true, output: 'a' });
    });

    it('goes past the recent keys to one that it can forget', async () => {
      const ledger = limited();
      for (const key of ['1', '2', '3', '4']) await finish(ledger, key, key);
      wait(11);
      await finish(ledger, '5', '5');
      await finish(ledger, '6', '6');
      wait(5);
      for (const key of ['7', '8']) await finish(ledger, key, key);

      for (const key of ['5', '6', '7', '8']) {
        expect(await ledger.claim(call({ key }))).toEqual({ replay: true, output: key });
      }
      await expect(ledger.claim(call({ key: '9' }))).rejects.toBeInstanceOf(IdempotencyLimitError);
    });

    /** `parts` 4 KiB parts of results for each half of the ledger, next to 100 keys. */
    const withParts = (parts: number) => ({
      ...limits,
      maxKeys: 100,
      maxKeysPerCaller: 100,
      maxBytes: 100 * 3072 + 2 * parts * 5120,
    });

    it('does not keep a result for which only recent ones would have to go', async () => {
      const ledger = new IdempotencyLedger(storage, withParts(16));
      const output = 'x'.repeat(15 * 1024);
      for (let i = 0; i < 4; i++) expect(await finish(ledger, 'key', output, by(`session:${i}`))).toBe(true);

      expect(await finish(ledger, 'key', output, by('session:4'))).toBe(false);
      await expect(ledger.claim(call({ key: 'key', ...by('session:4') }))).rejects.toBeInstanceOf(
        IdempotencyResultNotKeptError,
      );
      for (let i = 0; i < 4; i++) {
        expect(await ledger.claim(call({ key: 'key', ...by(`session:${i}`) }))).toEqual({ replay: true, output });
      }

      wait(11);
      expect(await finish(ledger, 'later', output, by('session:4'))).toBe(true);
      const repeats = await Promise.allSettled(
        [0, 1, 2, 3].map((i) => ledger.claim(call({ key: 'key', ...by(`session:${i}`) }))),
      );
      const dropped = repeats.flatMap((repeat) => (repeat.status === 'rejected' ? [repeat.reason] : []));
      expect(dropped).toEqual([expect.any(IdempotencyResultNotKeptError)]);
    });

    it('drops nothing for a result it has no room for', async () => {
      const ledger = new IdempotencyLedger(storage, { ...withParts(16), maxBytesPerCaller: 32 * 1024 });
      const output = 'x'.repeat(15 * 1024);
      for (const [key, owner] of [
        ['1', 'bob'],
        ['2', 'bob'],
        ['3', 'carl'],
        ['4', 'carl'],
      ]) {
        expect(await finish(ledger, key, output, by(owner, false))).toBe(true);
      }

      expect(await finish(ledger, '5', output, by('dana', false))).toBe(false);
      // A caller at its own limit takes the places of its own
      expect(await finish(ledger, '6', output, by('bob', false))).toBe(true);
      await expect(ledger.claim(call({ key: '1', ...by('bob', false) }))).rejects.toBeInstanceOf(
        IdempotencyResultNotKeptError,
      );
      for (const [key, owner] of [
        ['2', 'bob'],
        ['3', 'carl'],
        ['4', 'carl'],
        ['6', 'bob'],
      ]) {
        expect((await ledger.claim(call({ key, ...by(owner, false) }))).replay).toBe(true);
      }
    });

    it('keeps the key of a call that finishes while a newer one looks for a place', async () => {
      const ledger = new IdempotencyLedger(storage, { ...limits, maxKeys: 2 });
      const slow = await ledger.claim(call({ key: 'slow', ttlSeconds: 86_400, ...by('session:1') }));
      if (slow.replay) throw new Error('expected a claim');
      wait(11);
      const { deleteIfEquals } = storage;
      jest.spyOn(storage, 'deleteIfEquals').mockImplementationOnce(async (key, value) => {
        await slow.complete('slow');
        return deleteIfEquals.call(storage, key, value);
      });

      await expect(ledger.claim(call({ key: 'new', ...by('session:2') }))).rejects.toBeInstanceOf(
        IdempotencyLimitError,
      );
      expect(await ledger.claim(call({ key: 'slow', ...by('session:1') }))).toEqual({ replay: true, output: 'slow' });
    });

    it('leaves nothing of the keys it forgot', async () => {
      const ledger = new IdempotencyLedger(storage, { ...withParts(16), maxKeys: 8 });
      for (let i = 0; i < 40; i++) {
        await finish(ledger, 'key', 'x'.repeat(5000), by(`session:${i}`));
        await finish(ledger, 'key', 'x'.repeat(5000), by(`user:${i}`, false));
        wait(11);
      }

      // For each of 8 keys: the record, its places, and two parts with theirs; the counts of the ledger and of two callers
      const perAnonymous = 1 + 1 + 2 * 2;
      const perSignedIn = 1 + 2 + 2 * 3;
      expect((await storage.keys('*')).length).toBeLessThanOrEqual(4 * (perAnonymous + perSignedIn) + 4 + 2 * 2);
    });

    it.each([true, false])(
      'puts a result in the place of its checkpoint, for a caller signed in: %s',
      async (signedIn) => {
        const ledger = new IdempotencyLedger(storage, withParts(16));
        const caller = by('user:ada', !signedIn);
        const output = 'x'.repeat(5000);
        for (let i = 0; i < 7; i++) {
          const claim = await ledger.claim(call({ key: `key-${i}`, ...caller }));
          if (claim.replay) throw new Error('expected a claim');
          await claim.checkpoint(output);
          expect(await claim.complete(output)).toBe(true);
        }
        const released = await ledger.claim(call({ key: 'released', ...caller }));
        if (released.replay) throw new Error('expected a claim');
        await released.checkpoint(output);
        await released.release();

        expect((await storage.keys('part:*')).length).toBe(7 * 2);
        for (let i = 0; i < 7; i++) {
          expect(await ledger.claim(call({ key: `key-${i}`, ...caller }))).toEqual({ replay: true, output });
        }
      },
    );

    it('takes back the room of what a caller dropped itself', async () => {
      const ledger = new IdempotencyLedger(storage, withParts(16));
      const output = 'x'.repeat(15 * 1024);
      for (let i = 0; i < 12; i++) expect(await finish(ledger, `key-${i}`, output)).toBe(true);
    });
  });

  describe('idempotency options', () => {
    it.each([
      { maxKeysPerCaller: 0 },
      { maxBytesPerCaller: 1000 },
      { maxKeys: 1 },
      { maxBytes: 15 * 1024 * 1024 },
      { maxKeys: 10_000, maxBytes: 32 * 1024 * 1024 },
      { maxResultBytes: -1 },
      { maxResultBytes: 1024 ** 3 },
      { maxBytesPerCaller: 1024 * 1024 },
      { maxBytesPerCaller: 32 * 1024 * 1024, maxResultBytes: 9 * 1024 * 1024 },
      { maxBytes: 180 * 1024 * 1024, maxResultBytes: 16 * 1024 * 1024 },
    ])('refuses %j', (options) => {
      expect(idempotencyOptionsSchema.safeParse(options).success).toBe(false);
    });

    it.each([{ maxResultBytes: 16 * 1024 * 1024 }, { maxBytes: 200 * 1024 * 1024, maxResultBytes: 16 * 1024 * 1024 }])(
      'takes %j, and the defaults of the rest fit it in memory and in a store',
      (options) => {
        expect(idempotencyOptionsSchema.parse(options)).toEqual(options);
        for (const isInMemory of [true, false]) {
          const limits = idempotencyLimitsOf(options, isInMemory);
          expect(limits.maxKeys).toBeGreaterThanOrEqual(20_000);
          expect(limits.maxBytesPerCaller).toBeGreaterThanOrEqual(4 * limits.maxResultBytes);
          expect(limits.maxBytes).toBeGreaterThanOrEqual(limits.maxKeys * 3072 + 8 * limits.maxResultBytes);
        }
      },
    );

    it('takes limits that fit each other, and has defaults for the rest', () => {
      const options = { maxBytesPerCaller: 1024 * 1024, maxResultBytes: 256 * 1024 };
      expect(idempotencyOptionsSchema.parse(options)).toEqual(options);
      expect(idempotencyLimitsOf(undefined)).toEqual({
        maxKeys: 20_000,
        maxBytes: 134_217_728,
        maxKeysPerCaller: 2_000,
        maxBytesPerCaller: 8_388_608,
        maxResultBytes: 1_048_576,
      });
      expect(idempotencyLimitsOf(undefined, false)).toMatchObject({
        maxKeys: 500_000,
        maxBytes: 4_294_967_296,
        maxKeysPerCaller: 10_000,
        maxBytesPerCaller: 33_554_432,
      });
      // The default of one leaves room for the other
      expect(idempotencyLimitsOf({ maxKeys: 100_000 })).toMatchObject({ maxBytes: 2 * 100_000 * 3072 });
      expect(idempotencyLimitsOf({ maxResultBytes: 4_194_304 })).toMatchObject({ maxBytesPerCaller: 16_777_216 });
      expect(idempotencyLimitsOf({ maxBytes: 32 * 1024 * 1024 })).toMatchObject({ maxKeys: 5461 });
    });
  });

  /** The record key of `call()`, read from a claim the ledger writes and frees. */
  async function recordKeyOf(ledger: IdempotencyLedger): Promise<string> {
    const probe = await ledger.claim(call());
    const [key] = await recordKeys();
    if (!probe.replay) await probe.release();
    return key;
  }
});
