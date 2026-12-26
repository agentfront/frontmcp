/**
 * The `commandTimeout` of a Redis store the plugin opens: a value no timer can wait for is refused when the plugin is
 * configured.
 */
import 'reflect-metadata';

import { CachePluginConfigurationError } from '../cache.errors';
import CachePlugin from '../cache.plugin';
import type { CachePluginOptions } from '../cache.types';

const withLimit: Array<[type: string, options: (commandTimeout: unknown) => CachePluginOptions]> = [
  [
    'redis',
    (commandTimeout) => ({ type: 'redis', config: { host: 'localhost', port: 6379, commandTimeout } }) as never,
  ],
  ['global-store', (commandTimeout) => ({ type: 'global-store', commandTimeout }) as never],
];

describe.each(withLimit)('CachePlugin commandTimeout with type %p', (_type, options) => {
  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 31, '500', null])('refuses %p', (commandTimeout) => {
    const configure = () => CachePlugin.init(options(commandTimeout));

    expect(configure).toThrow(CachePluginConfigurationError);
    expect(configure).toThrow(
      `CachePlugin commandTimeout must be a whole number of milliseconds from 1 to 2147483647, got ${String(commandTimeout)}.`,
    );
  });

  it.each([undefined, 1, 2 ** 31 - 1])('takes %p', (commandTimeout) => {
    expect(() => CachePlugin.init(options(commandTimeout))).not.toThrow();
  });
});
