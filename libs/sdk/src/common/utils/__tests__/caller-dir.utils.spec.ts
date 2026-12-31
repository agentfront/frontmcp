/**
 * Unit tests for the shared {@link captureCallerDir} / {@link parseCallerDir}
 * call-site capture helper used by the `@Skill` / `@FrontMcp` / `@App` decorator
 * factories to anchor relative file paths to the user's defining module.
 */
import { dirname, pathToFileURL } from '@frontmcp/utils';

import { captureCallerDir, captureCallerFile, declaredIn, firstCallerFile, parseCallerDir } from '../caller-dir.utils';

describe('parseCallerDir (pure stack parser)', () => {
  it('reads a file URL where node:url cannot be required, as in an ES module, with its drive and spaces', () => {
    const url = jest.requireActual<typeof import('node:url')>('node:url');
    const required = jest.spyOn(url, 'fileURLToPath').mockImplementation(() => {
      throw new ReferenceError('require is not defined');
    });

    expect(parseCallerDir('Error\n    at file:///C:/my%20app/server.js:1:1')).toBe('C:/my app');
    expect(parseCallerDir('Error\n    at file:///srv/my%20app/server.js:1:1')).toBe('/srv/my app');
    required.mockRestore();
  });

  it('always self-skips caller-dir.utils.ts; first non-skipped frame wins', () => {
    const stack = [
      'Error',
      '    at captureCallerDir (/abs/path/sdk/src/common/utils/caller-dir.utils.ts:43:15)',
      '    at FrontMcp (/abs/path/sdk/src/common/decorators/front-mcp.decorator.ts:76:21)',
      '    at Object.<anonymous> (/abs/path/user/src/server.ts:12:1)',
      '    at Module._compile (node:internal/modules/cjs/loader:1356:14)',
    ].join('\n');
    // caller-dir.utils.ts is ALWAYS skipped (it sits between the factory and the
    // user frame); with no other skip the decorator frame is next.
    expect(parseCallerDir(stack)).toBe('/abs/path/sdk/src/common/decorators');
  });

  it('skips a caller-supplied basename so the user frame wins', () => {
    const stack = [
      'Error',
      '    at captureCallerDir (/abs/path/sdk/src/common/utils/caller-dir.utils.ts:43:15)',
      '    at FrontMcp (/abs/path/sdk/src/common/decorators/front-mcp.decorator.ts:76:21)',
      '    at Object.<anonymous> (/abs/path/user/src/server.ts:12:1)',
    ].join('\n');
    expect(parseCallerDir(stack, ['caller-dir.utils.ts', 'front-mcp.decorator.ts'])).toBe('/abs/path/user/src');
  });

  it('returns the dirname of the first user ESM frame (file:// URL)', () => {
    const stack = [
      'Error',
      '    at FrontMcp (/abs/path/sdk/src/common/decorators/front-mcp.decorator.ts:76:21)',
      '    at file:///abs/path/user/src/server.ts:12:1',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:218:25)',
    ].join('\n');
    expect(parseCallerDir(stack, ['front-mcp.decorator.ts'])).toBe(dirname('/abs/path/user/src/server.ts'));
  });

  it('skips node_modules frames', () => {
    const stack = [
      'Error',
      '    at someHelper (/abs/path/node_modules/some-lib/index.js:42:7)',
      '    at Object.<anonymous> (/abs/path/user/src/server.ts:12:1)',
    ].join('\n');
    expect(parseCallerDir(stack)).toBe('/abs/path/user/src');
  });

  it('skips @frontmcp/ and /dist/ framework frames', () => {
    const stack = [
      'Error',
      '    at FrontMcp (/repo/node_modules/@frontmcp/sdk/dist/decorators.js:1:1)',
      '    at boot (/repo/libs/sdk/dist/cjs/front-mcp/instance.js:1:1)',
      '    at Object.<anonymous> (/repo/user/app.ts:9:1)',
    ].join('\n');
    expect(parseCallerDir(stack)).toBe('/repo/user');
  });

  it('skips node: internal frames', () => {
    const stack = [
      'Error',
      '    at processTicksAndRejections (node:internal/process/task_queues:104:5)',
      '    at Object.<anonymous> (/abs/path/user/src/server.ts:12:1)',
    ].join('\n');
    expect(parseCallerDir(stack)).toBe('/abs/path/user/src');
  });

  it('matches by basename, NOT substring (foo.decorator.spec.ts is not skipped)', () => {
    const stack = [
      'Error',
      '    at FrontMcp (/abs/path/sdk/src/common/decorators/front-mcp.decorator.ts:76:21)',
      '    at Object.<anonymous> (/abs/path/sdk/src/__tests__/front-mcp.decorator.spec.ts:50:1)',
    ].join('\n');
    expect(parseCallerDir(stack, ['front-mcp.decorator.ts'])).toBe('/abs/path/sdk/src/__tests__');
  });

  it('returns undefined for an undefined stack', () => {
    expect(parseCallerDir(undefined)).toBeUndefined();
  });

  it('returns undefined when no user frames are present', () => {
    const stack = [
      'Error',
      '    at FrontMcp (/abs/path/node_modules/@frontmcp/sdk/dist/x.js:1:1)',
      '    at processTicksAndRejections (node:internal/process/task_queues:104:5)',
    ].join('\n');
    expect(parseCallerDir(stack, ['x.js'])).toBeUndefined();
  });

  it('caps iteration at 30 frames', () => {
    const lines = ['Error'];
    for (let i = 0; i < 50; i++) {
      lines.push(
        i === 34
          ? '    at Object.<anonymous> (/abs/path/user/src/late.ts:1:1)'
          : '    at internal (/abs/path/node_modules/x/index.js:1:1)',
      );
    }
    expect(parseCallerDir(lines.join('\n'))).toBeUndefined();
  });

  it('ignores absurdly long lines (ReDoS guard)', () => {
    const longLine = '    at x (' + 'a'.repeat(3000) + ':1:1)';
    const stack = ['Error', longLine, '    at Object.<anonymous> (/abs/path/user/src/server.ts:12:1)'].join('\n');
    expect(parseCallerDir(stack)).toBe('/abs/path/user/src');
  });
});

describe('captureCallerDir (live stack)', () => {
  it('returns this spec file directory when called directly (no skip)', () => {
    // The first user frame is THIS spec file; nothing here is framework-skipped.
    const dir = captureCallerDir();
    expect(dir).toBeDefined();
    expect(dir).toContain('__tests__');
  });

  it('returns undefined-safe value without throwing', () => {
    expect(() => captureCallerDir(['nonexistent.ts'])).not.toThrow();
  });
});

describe('parseCallerDir in a browser (#681)', () => {
  it('returns undefined when the runtime has no dirname, instead of throwing', () => {
    jest.isolateModules(() => {
      jest.doMock('@frontmcp/utils', () => ({
        ...jest.requireActual('@frontmcp/utils'),
        // @frontmcp/utils' browser build: there is no file system to take a directory of
        dirname: () => {
          throw new Error('path.dirname() is not available in browser environments');
        },
      }));
      const { parseCallerDir: parseInBrowser } = require('../caller-dir.utils') as typeof import('../caller-dir.utils');
      const stack = ['Error', '    at Object.<anonymous> (http://localhost:5173/src/main.ts:12:1)'].join('\n');

      expect(parseInBrowser(stack)).toBeUndefined();
    });
  });
});

describe('captureCallerFile', () => {
  it('names the file of the code that called it', () => {
    expect(captureCallerFile()).toBe(__filename);
  });

  it('is undefined when the runtime refuses call sites', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    Object.defineProperty(Error, 'prepareStackTrace', {
      configurable: true,
      get: () => undefined,
      set: () => {
        throw new TypeError('frozen');
      },
    });
    try {
      expect(captureCallerFile()).toBeUndefined();
    } finally {
      if (descriptor) Object.defineProperty(Error, 'prepareStackTrace', descriptor);
      else Reflect.deleteProperty(Error, 'prepareStackTrace');
    }
  });

  it('skips its own module (one bundle holding the decorator too), node internals and skipped basenames', () => {
    const files = [
      '/srv/app/dist/sdk-bundle.js',
      '/srv/app/dist/sdk-bundle.js',
      'node:internal/modules/cjs/loader',
      '/srv/app/dist/resource.decorator.js',
      pathToFileURL('/srv/app/dist/reports.resource.js').href,
    ];

    expect(firstCallerFile(files, ['resource.decorator.js'])).toBe('/srv/app/dist/reports.resource.js');
    expect(firstCallerFile(files.slice(0, 4), ['resource.decorator.js'])).toBeUndefined();
    expect(firstCallerFile([])).toBeUndefined();
  });

  it('names a module of an installed package, not the module that required the package', () => {
    const sdk = '/srv/node_modules/@frontmcp/sdk/index.js';
    const declaring = '/srv/node_modules/@acme/reports/dist/reports.resource.js';
    const files = [sdk, sdk, declaring, 'node:internal/modules/cjs/loader', '/srv/app/dist/main.js'];

    expect(firstCallerFile(files)).toBe(declaring);
  });
});

describe('declaredIn (a declaration whose module the build names)', () => {
  const declaringDir = () => captureCallerDir();

  it('gives the declaration the named folder, and the next one the stack again', () => {
    const fromTheStack = declaringDir();

    expect(declaredIn('/frontmcp-project/src/skills', declaringDir)()).toBe('/frontmcp-project/src/skills');
    expect(declaringDir()).toBe(fromTheStack);
  });

  it('keeps the folder of the outer declaration around an inner one, also when that one throws', () => {
    const failing = declaredIn('/inner', () => {
      throw new Error('refused');
    });
    const outer = declaredIn('/outer', () => {
      expect(failing).toThrow('refused');
      return [declaredIn('/inner', declaringDir)(), declaringDir()];
    });

    expect(outer()).toEqual(['/inner', '/outer']);
  });

  it('passes the arguments and the result on', () => {
    expect(declaredIn('/src', (first: number, second: number) => first - second)(5, 2)).toBe(3);
  });
});
