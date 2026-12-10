import { canonicalJson, createStorage, sha256Hex, type RootStorage } from '@frontmcp/utils';

import { IdempotencyKeyConflictError, IdempotencyKeyInProgressError } from '../../../errors/idempotency.errors';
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

describe('IdempotencyLedger', () => {
  let storage: RootStorage;

  beforeEach(async () => {
    storage = await createStorage({ type: 'memory' });
  });

  afterEach(async () => {
    await storage.disconnect();
  });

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
      await storage.set(`${(await storage.keys('*'))[0]}:lease`, 'stale', { ttlSeconds: 30 });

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

    /** The record key of `call()`, read from a claim the ledger writes and frees. */
    async function recordKeyOf(ledger: IdempotencyLedger): Promise<string> {
      const probe = await claimed(ledger);
      const key = (await storage.keys('*')).find((name) => !name.endsWith(':lease')) as string;
      await probe.release();
      return key;
    }

    function hashOfArguments(): string {
      return sha256Hex(canonicalJson(call().arguments));
    }
  });
});
