import { MissingPackageError } from '../../errors/sdk.errors';
import { importOptionalPeer, importWithRequireFallback } from '../dynamic-import.utils';

describe('importWithRequireFallback (issue #680)', () => {
  it('uses the dynamic import when it works and never calls require', async () => {
    const requireFallback = jest.fn(() => ({ from: 'require' }));
    const mod = await importWithRequireFallback(async () => ({ from: 'import' }), requireFallback);
    expect(mod).toEqual({ from: 'import' });
    expect(requireFallback).not.toHaveBeenCalled();
  });

  it("falls back to require when the runtime refuses the dynamic import (Jest's VM without the flag)", async () => {
    const vmError = Object.assign(
      new TypeError('A dynamic import callback was invoked without --experimental-vm-modules'),
      {
        code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG',
      },
    );
    const mod = await importWithRequireFallback(
      () => Promise.reject(vmError),
      () => ({ from: 'require' }),
    );
    expect(mod).toEqual({ from: 'require' });
  });

  it('rethrows the original import error when require fails too (a missing package stays reported as missing)', async () => {
    const importError = new Error("Cannot find package 'nope'");
    await expect(
      importWithRequireFallback(
        () => Promise.reject(importError),
        () => {
          throw new ReferenceError('require is not defined');
        },
      ),
    ).rejects.toBe(importError);
  });
});

describe('importOptionalPeer (#1646)', () => {
  const notInstalled = (message: string, code = 'MODULE_NOT_FOUND') => Object.assign(new Error(message), { code });

  it('returns the module when it is installed', async () => {
    expect(await importOptionalPeer('croner', 'A cron schedule', async () => ({ Cron: 'cron' }))).toEqual({
      Cron: 'cron',
    });
  });

  it.each([
    ['require', notInstalled("Cannot find module 'croner'\nRequire stack:")],
    ['import', notInstalled("Cannot find package 'croner' imported from /app/server.mjs", 'ERR_MODULE_NOT_FOUND')],
    ["a Worker's bundle (#1948)", new Error('No such module "croner".')],
  ])('names the package and the feature when %s cannot find it', async (_loader, error) => {
    const loaded = importOptionalPeer('croner', 'A cron schedule', () => Promise.reject(error));

    await expect(loaded).rejects.toThrow(new MissingPackageError('croner', 'A cron schedule'));
    await expect(loaded).rejects.toMatchObject({ code: 'MISSING_PACKAGE', packageName: 'croner' });
  });

  it('rethrows another missing module, or any other failure, as it is', async () => {
    const missingDependency = notInstalled("Cannot find module 'luxon'");
    const otherWorkerModule = new Error('No such module "luxon".');
    await expect(importOptionalPeer('croner', 'A cron schedule', () => Promise.reject(otherWorkerModule))).rejects.toBe(
      otherWorkerModule,
    );
    const broken = new SyntaxError('Unexpected token');

    await expect(importOptionalPeer('croner', 'A cron schedule', () => Promise.reject(missingDependency))).rejects.toBe(
      missingDependency,
    );
    await expect(importOptionalPeer('croner', 'A cron schedule', () => Promise.reject(broken))).rejects.toBe(broken);
  });
});
