import { createStorage, type RootStorage } from '@frontmcp/utils';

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
      const [recordKey] = await storage.keys('*');
      await storage.delete(recordKey);
      const current = await ledger.claim(call());
      if (current.replay) throw new Error('expected a claim');

      await expect(late.complete({ chargeId: 'ch_late' })).rejects.toThrow();
      await late.release();

      await expect(ledger.claim(call())).rejects.toBeInstanceOf(IdempotencyKeyInProgressError);
      await current.complete({ chargeId: 'ch_2' });
      expect(await ledger.claim(call())).toEqual({ replay: true, output: { chargeId: 'ch_2' } });
    });
  });
});
