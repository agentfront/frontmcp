import {
  getCwd,
  getEnv,
  getEnvFlag,
  getNodeEnv,
  isDebug,
  isDevelopment,
  isEdgeRuntime,
  isProduction,
  isServerless,
  setEnv,
  supportsAnsi,
} from '../browser-env';

const NAME = 'FRONTMCP_BROWSER_ENV_SPEC';

/** Reads with `process` replaced by a page's shim, or by the one of a runtime that defines `EdgeRuntime`. */
function withProcess<T>(shim: unknown, read: () => T, { edgeRuntime }: { edgeRuntime: boolean }): T {
  const realProcess = globalThis.process;
  const scope = globalThis as { EdgeRuntime?: string };
  globalThis.process = shim as NodeJS.Process;
  if (edgeRuntime) scope.EdgeRuntime = 'edge-runtime';
  try {
    return read();
  } finally {
    globalThis.process = realProcess;
    delete scope.EdgeRuntime;
  }
}

describe('the variables of a runtime that defines EdgeRuntime', () => {
  const onEdge = <T>(env: Record<string, string>, read: () => T) => withProcess({ env }, read, { edgeRuntime: true });
  const inPage = <T>(env: Record<string, string>, read: () => T) => withProcess({ env }, read, { edgeRuntime: false });

  it('are read, and those of a page with a process of its own are not', () => {
    const env = { [NAME]: 'a-value' };

    expect(onEdge(env, () => getEnv(NAME))).toBe('a-value');
    expect(onEdge(env, () => getEnv(NAME, 'fallback'))).toBe('a-value');
    expect(inPage(env, () => getEnv(NAME))).toBeUndefined();
  });

  it('leave the default to one that is unset, and to a process without env', () => {
    const readBoth = () => [getEnv(NAME, 'fallback'), getEnv('ANOTHER', 'fallback')];

    expect(onEdge({ ANOTHER: 'a-value' }, readBoth)).toEqual(['fallback', 'a-value']);
    expect(withProcess({}, readBoth, { edgeRuntime: true })).toEqual(['fallback', 'fallback']);
    expect(withProcess(undefined, readBoth, { edgeRuntime: true })).toEqual(['fallback', 'fallback']);
  });

  it('turn a flag on with 1 or true, as on Node', () => {
    const flags = ['1', 'true', '0', 'yes'].map((value) => onEdge({ [NAME]: value }, () => getEnvFlag(NAME)));

    expect(flags).toEqual([true, true, false, false]);
    expect([onEdge({ DEBUG: '1' }, isDebug), inPage({ DEBUG: '1' }, isDebug)]).toEqual([true, false]);
  });
});

describe('Browser env polyfill', () => {
  describe('getEnv', () => {
    it('should return undefined for any key', () => {
      expect(getEnv('NODE_ENV')).toBeUndefined();
      expect(getEnv('HOME')).toBeUndefined();
      expect(getEnv('ANYTHING')).toBeUndefined();
    });

    it('should return default value when provided', () => {
      expect(getEnv('NODE_ENV', 'fallback')).toBe('fallback');
      expect(getEnv('MISSING', 'default')).toBe('default');
    });
  });

  describe('getNodeEnv', () => {
    it('reports no NODE_ENV when the page defines none', () => {
      const original = process.env['NODE_ENV'];
      delete process.env['NODE_ENV'];
      try {
        expect(getNodeEnv()).toBeUndefined();
      } finally {
        if (original !== undefined) process.env['NODE_ENV'] = original;
      }
    });
  });

  describe('getCwd', () => {
    it('should return root path', () => {
      expect(getCwd()).toBe('/');
    });
  });

  describe('isProduction', () => {
    it('should return false', () => {
      expect(isProduction()).toBe(false);
    });
  });

  describe('isDevelopment', () => {
    it('should return false', () => {
      expect(isDevelopment()).toBe(false);
    });
  });

  describe('getEnvFlag', () => {
    it('should return false for any key', () => {
      expect(getEnvFlag('DEBUG')).toBe(false);
      expect(getEnvFlag('FRONTMCP_PERF')).toBe(false);
    });
  });

  describe('isDebug', () => {
    it('should return false', () => {
      expect(isDebug()).toBe(false);
    });
  });

  describe('setEnv', () => {
    it('should be a no-op', () => {
      expect(() => setEnv('KEY', 'value')).not.toThrow();
    });
  });

  describe('isEdgeRuntime', () => {
    it('should return false', () => {
      expect(isEdgeRuntime()).toBe(false);
    });
  });

  describe('isServerless', () => {
    it('should return false', () => {
      expect(isServerless()).toBe(false);
    });
  });

  describe('supportsAnsi', () => {
    it('should return false', () => {
      expect(supportsAnsi()).toBe(false);
    });
  });
});
