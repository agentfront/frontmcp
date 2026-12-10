/** A browser or worker `#observability` resolves no package, so the missing-package check never reads `require`. */
import { observabilityPlugins } from '../observability-scope.helper';

jest.mock('#observability', () => jest.requireActual('../../third-party/browser-observability'));

describe('observabilityPlugins in a browser build without a registered @frontmcp/observability', () => {
  it('starts without the plugin and says to install the package', () => {
    const logger = { warn: jest.fn(), info: jest.fn(), verbose: jest.fn() };

    const plugins = observabilityPlugins({
      config: { tracing: false, logging: false },
      logger: logger as never,
      globalProviders: {} as never,
    });

    expect(plugins).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('@frontmcp/observability is not installed'));
  });
});
