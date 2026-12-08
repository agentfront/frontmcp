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
});
