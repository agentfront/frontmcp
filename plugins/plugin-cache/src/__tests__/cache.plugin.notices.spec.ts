/**
 * At startup, the cache plugin says once per process which two 1.x defaults change in 2.0 (#1643, #1644), when it is
 * registered without `singleFlight`, `keyBy` or `partition`.
 */
import 'reflect-metadata';

import { keyByGrants } from '../cache.key-helpers';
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
  it('gives one notice naming both 2.0 changes, once, and none when an option is set', () => {
    const logger = { info: jest.fn() };

    startWith({ type: 'memory', singleFlight: false }, logger);
    startWith({ type: 'memory', keyBy: keyByGrants }, logger);
    startWith({ type: 'memory', partition: 'caller' }, logger);
    expect(logger.info).not.toHaveBeenCalled();

    startWith({ type: 'memory' }, logger);
    startWith({ type: 'redis-client', client: {} as never }, logger);

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0][0]).toEqual(expect.stringContaining('#1643'));
    expect(logger.info.mock.calls[0][0]).toEqual(expect.stringContaining('#1644'));
  });
});
