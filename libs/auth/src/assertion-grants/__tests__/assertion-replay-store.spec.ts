import { MemoryStorageAdapter, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

import type { AuthLogger } from '../../common/auth-logger.interface';
import {
  AssertionGrantStartupError,
  prepareAssertionReplayStore,
  prepareSingleUseStore,
} from '../assertion-replay-store';

function capturingLogger(): AuthLogger & { lines: Array<{ level: string; args: unknown[] }> } {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const capture =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, args });
  return { lines, info: capture('info'), warn: capture('warn'), error: capture('error'), debug: capture('debug') };
}

async function memory(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

/** A storage without a conditional write, as Cloudflare KV. */
async function kvAdapter(): Promise<StorageAdapter> {
  const kv = await memory();
  jest.spyOn(kv, 'setIfAbsent').mockRejectedValue(new StorageNotSupportedError('setIfAbsent', 'kv'));
  jest.spyOn(kv, 'set').mockRejectedValue(new StorageNotSupportedError('set ifNotExists', 'kv'));
  return kv;
}

describe('prepareAssertionReplayStore', () => {
  it('refuses a store without a conditional write unless allowPerInstanceReplay is set', async () => {
    const logger = capturingLogger();
    await expect(
      prepareAssertionReplayStore({
        persistent: await kvAdapter(),
        allowPerInstanceReplay: false,
        deployment: 'standalone',
        logger,
        createMemory: memory,
      }),
    ).rejects.toBeInstanceOf(AssertionGrantStartupError);
  });

  it('uses memory with one warning when allowPerInstanceReplay is set for a store without a conditional write', async () => {
    const logger = capturingLogger();
    const store = await prepareAssertionReplayStore({
      persistent: await kvAdapter(),
      allowPerInstanceReplay: true,
      deployment: 'standalone',
      logger,
      createMemory: memory,
    });
    expect(store).toBeInstanceOf(MemoryStorageAdapter);
    expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it.each(['serverless', 'distributed'])('refuses memory in a %s deployment unless allowed', async (deployment) => {
    // Without a token storage, and with one that a host configured as memory
    for (const persistent of [undefined, await memory()]) {
      const logger = capturingLogger();
      const setup = { persistent, deployment, logger, createMemory: memory };
      const refused = prepareAssertionReplayStore({ ...setup, allowPerInstanceReplay: false });
      await expect(refused).rejects.toThrow(deployment);
      await prepareAssertionReplayStore({ ...setup, allowPerInstanceReplay: true });
      expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
    }
  });

  it('warns once, naming the deployment, for memory in a single-instance deployment', async () => {
    const logger = capturingLogger();
    await prepareAssertionReplayStore({
      persistent: undefined,
      allowPerInstanceReplay: false,
      deployment: 'standalone',
      logger,
      createMemory: memory,
    });
    const warnings = logger.lines.filter((line) => line.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0].args[0])).toContain('standalone');
  });

  it('keeps a persistent store with a conditional write, silently', async () => {
    const logger = capturingLogger();
    const persistent = await memory();
    // A shared store (Redis, SQLite) with a conditional write
    const shared = {
      get: (name: string) => persistent.get(name),
      set: (name: string, value: string, options?: { ttlSeconds?: number; ifNotExists?: boolean }) =>
        persistent.set(name, value, options),
      setIfAbsent: (name: string, value: string, options?: { ttlSeconds?: number }) =>
        persistent.setIfAbsent(name, value, options),
    } as unknown as StorageAdapter;
    const store = await prepareAssertionReplayStore({
      persistent: shared,
      allowPerInstanceReplay: false,
      deployment: 'distributed',
      logger,
      createMemory: memory,
    });
    expect(store).toBe(shared);
    expect(logger.lines).toEqual([]);
  });
});

describe('prepareSingleUseStore', () => {
  const OPTION = 'auth.clientAssertions.allowPerInstanceReplay';

  it('is the token storage when it has a conditional write', async () => {
    const logger = capturingLogger();
    const persistent = await memory();
    const setup = { persistent, allowPerInstanceReplay: false, logger, createMemory: memory };

    expect(await prepareSingleUseStore(setup)).toBe(persistent);
    expect(logger.lines).toEqual([]);
  });

  it('refuses a storage without one, and names what it records and the option', async () => {
    const setup = { persistent: await kvAdapter(), logger: capturingLogger(), createMemory: memory };
    const refused = prepareSingleUseStore({ ...setup, allowPerInstanceReplay: false });

    await expect(refused).rejects.toBeInstanceOf(AssertionGrantStartupError);
    await expect(refused).rejects.toThrow(/no conditional write, so used connect links/);
    await expect(refused).rejects.toThrow(`${OPTION}: true`);
  });

  it('is a memory of this instance with the option, with one warning', async () => {
    const logger = capturingLogger();
    const persistent = await kvAdapter();
    const store = await prepareSingleUseStore({
      persistent,
      allowPerInstanceReplay: true,
      logger,
      createMemory: memory,
    });

    expect(store).toBeInstanceOf(MemoryStorageAdapter);
    expect(store).not.toBe(persistent);
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]).toMatchObject({ level: 'warn', args: [expect.stringContaining(OPTION)] });
  });

  it("fails with the storage's own error when it does not answer, so it can be asked again", async () => {
    const persistent = await memory();
    const away = new Error('the storage is away');
    jest.spyOn(persistent, 'set').mockRejectedValue(away);
    jest.spyOn(persistent, 'setIfAbsent').mockRejectedValue(away);
    const setup = { persistent, allowPerInstanceReplay: false, logger: capturingLogger(), createMemory: memory };

    await expect(prepareSingleUseStore(setup)).rejects.toBe(away);
  });
});
