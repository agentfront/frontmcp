import { registerOptionalModule } from '@frontmcp/utils';

import { probeOptionalDependency } from '../../scope/optional-dependency.util';
import { requireObservability as requireInBrowser } from '../browser-observability';

const REGISTRY = Symbol.for('frontmcp.bundledOptionalModules');
const OBSERVABILITY = '@frontmcp/observability';

describe('#observability', () => {
  afterEach(() => {
    (globalThis as unknown as Record<symbol, Map<string, unknown>>)[REGISTRY]?.delete(OBSERVABILITY);
    jest.dontMock(OBSERVABILITY);
    jest.resetModules();
  });

  it('on Node, requires @frontmcp/observability the first time it is asked for', () => {
    const observability = { createCounter: jest.fn() };
    const load = jest.fn(() => observability);
    jest.doMock(OBSERVABILITY, load);

    jest.isolateModules(() => {
      const { requireObservability } = require('../observability');
      expect(load).not.toHaveBeenCalled();
      expect(requireObservability()).toBe(observability);
    });
  });

  it('in the browser, never reaches for the package: it is reported as not installed (#1944)', () => {
    let cause: unknown;
    try {
      requireInBrowser();
    } catch (error) {
      cause = error;
    }

    expect(cause).toBeInstanceOf(Error);
    const noResolver = (): string => {
      throw new Error('no require.resolve in a browser');
    };
    expect(probeOptionalDependency(OBSERVABILITY, cause, noResolver).status).toBe('not-installed');
  });

  it('in the browser, uses a copy the page registered', () => {
    const observability = { createCounter: jest.fn() };
    registerOptionalModule(OBSERVABILITY, observability);

    expect(requireInBrowser()).toBe(observability);
  });
});
