/** What the Approval plugin's grants let through: calls counted per grant, and a whole-script grant held by one run. */
import { createRootStorage, MemoryStorageAdapter } from '@frontmcp/utils';

import { CodeCallApprovalLedger } from '../review/approval-ledger';

async function ledgerAt(now: () => number = Date.now, maxEntries = 0) {
  const adapter = new MemoryStorageAdapter();
  await adapter.connect();
  const storage = createRootStorage(adapter).namespace('codecall-approvals');
  return { storage, ledger: new CodeCallApprovalLedger(storage, now, maxEntries) };
}

const HOUR_FROM_NOW = () => Date.now() + 3_600_000;

describe('CodeCallApprovalLedger', () => {
  it('lets a grant run as many calls as it allows, and counts them', async () => {
    const { ledger } = await ledgerAt();

    const spent: boolean[] = [];
    for (let call = 0; call < 3; call++) spent.push(await ledger.spendCall('grant-a', 2, HOUR_FROM_NOW()));

    expect(spent).toEqual([true, true, false]);
    expect(await ledger.callsOf('grant-a')).toBe(3);
    expect(await ledger.callsOf('grant-b')).toBe(0);
  });

  it('lets two calls that spend one grant together through only once', async () => {
    const { ledger } = await ledgerAt();

    const spent = await Promise.all([
      ledger.spendCall('grant-a', 1, HOUR_FROM_NOW()),
      ledger.spendCall('grant-a', 1, HOUR_FROM_NOW()),
    ]);

    expect(spent.filter(Boolean)).toHaveLength(1);
  });

  it('counts no new grant while a memory store holds as many entries as it may, and drops none of them', async () => {
    const { ledger, storage } = await ledgerAt(Date.now, 2);
    await ledger.spendCall('grant-a', 2, HOUR_FROM_NOW());
    await ledger.holdForRun('grant-b', 'run-1', HOUR_FROM_NOW());

    await expect(ledger.spendCall('grant-c', 1, HOUR_FROM_NOW())).rejects.toThrow('storage.memory.maxEntries');
    await expect(ledger.holdForRun('grant-c', 'run-1', HOUR_FROM_NOW())).rejects.toThrow('storage.memory.maxEntries');

    expect(await ledger.spendCall('grant-a', 2, HOUR_FROM_NOW())).toBe(true);
    expect(await ledger.holdForRun('grant-b', 'run-1', HOUR_FROM_NOW())).toBe(true);
    expect(await storage.keys('*')).toHaveLength(2);
  });

  it('spends nothing on a grant that no longer counts', async () => {
    const { ledger } = await ledgerAt();

    expect(await ledger.spendCall('grant-a', 5, Date.now() - 1)).toBe(false);
    expect(await ledger.holdForRun('grant-a', 'run-1', Date.now() - 1)).toBe(false);
  });

  it('lets nothing through when the grant stops counting while the count or the hold is being written', async () => {
    let now = 1_000_000;
    const { ledger, storage } = await ledgerAt(() => now);
    const countsUntil = now + 500;
    const passDeadline = () => void (now = countsUntil);
    const incrBy = storage.incrBy.bind(storage);
    jest.spyOn(storage, 'incrBy').mockImplementation(async (key, by) => {
      passDeadline();
      return incrBy(key, by);
    });
    const set = storage.set.bind(storage);
    jest.spyOn(storage, 'set').mockImplementation(async (key, value, options) => {
      passDeadline();
      return set(key, value, options);
    });

    expect(await ledger.spendCall('grant-a', 5, countsUntil)).toBe(false);
    now = countsUntil - 500;
    expect(await ledger.holdForRun('grant-a', 'run-1', countsUntil)).toBe(false);
    const [counter] = await storage.keys('calls:*');
    expect(await storage.ttl(counter)).toBeGreaterThan(0);
  });

  it('reads a stored value that is not a count as a grant with no call left', async () => {
    const { ledger, storage } = await ledgerAt();
    await ledger.spendCall('grant-a', 5, HOUR_FROM_NOW());
    const [key] = await storage.keys('calls:*');
    await storage.set(key, 'not a count');

    expect(await ledger.callsOf('grant-a')).toBe(Number.POSITIVE_INFINITY);
  });

  it('gives a whole-script grant to the first run that asks, for as often as that run asks', async () => {
    const { ledger } = await ledgerAt();

    expect(await ledger.holdForRun('grant-a', 'run-1', HOUR_FROM_NOW())).toBe(true);
    expect(await ledger.holdForRun('grant-a', 'run-1', HOUR_FROM_NOW())).toBe(true);
    expect(await ledger.holdForRun('grant-a', 'run-2', HOUR_FROM_NOW())).toBe(false);
    expect(await ledger.holdForRun('grant-b', 'run-2', HOUR_FROM_NOW())).toBe(true);
  });
});
