/**
 * At startup, the cache plugin says once per process which 1.x defaults its options keep that 2.0 changes (#1643).
 */
import 'reflect-metadata';

import CachePlugin from '../cache.plugin';
import { CacheNoticesToken } from '../cache.symbol';
import type { CachePluginOptions } from '../cache.types';

type NoticesProvider = { provide: unknown; useFactory: (logger: { info: jest.Mock }) => void };

function startWith(options: CachePluginOptions, logger: { info: jest.Mock }): void {
  const notices = CachePlugin.dynamicProviders(options).find(
    (provider) => (provider as NoticesProvider).provide === CacheNoticesToken,
  ) as NoticesProvider;
  notices.useFactory(logger);
}

describe('CachePlugin notices', () => {
  it('says once that 2.0 runs identical misses once, and not when singleFlight is set', () => {
    const logger = { info: jest.fn() };

    startWith({ type: 'memory', singleFlight: false }, logger);
    expect(logger.info).not.toHaveBeenCalled();

    startWith({ type: 'memory' }, logger);
    startWith({ type: 'redis-client', client: {} as never }, logger);

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0][0]).toContain('singleFlight: true');
  });
});
