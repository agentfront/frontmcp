import * as path from 'path';
import { type FrontmcpExecConfig } from '../config';

const mockBuild = jest.fn().mockResolvedValue({});
jest.mock('esbuild', () => ({ build: mockBuild }), { virtual: true });

const mockStatSync = jest.fn().mockReturnValue({ size: 12345 });
jest.mock('fs', () => ({ statSync: (...args: unknown[]) => mockStatSync(...args) }));

import { OPTIONAL_RUNTIME_PEERS } from '../../../package/runtime-packages';
import { bundleWithEsbuild, formatSize, optionalPeersPlugin } from '../esbuild-bundler';

beforeEach(() => {
  jest.clearAllMocks();
  mockBuild.mockResolvedValue({});
  mockStatSync.mockReturnValue({ size: 12345 });
});

describe('bundleWithEsbuild', () => {
  const defaultConfig: FrontmcpExecConfig = {
    name: 'my-app',
    version: '1.0.0',
  };

  it('should call esbuild.build with entry, outfile, platform, format, bundle', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    expect(mockBuild).toHaveBeenCalledTimes(1);
    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.entryPoints).toEqual(['/tmp/entry.js']);
    expect(buildArgs.outfile).toBe(path.join('/tmp/out', 'my-app.bundle.js'));
    expect(buildArgs.platform).toBe('node');
    expect(buildArgs.format).toBe('cjs');
    expect(buildArgs.bundle).toBe(true);
  });

  it('should use outputName for bundle filename when provided', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig, { outputName: 'custom-name' });

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.outfile).toBe(path.join('/tmp/out', 'custom-name.bundle.js'));
  });

  it('places a banner ahead of the bundled modules when one is given', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig, { banner: '// preamble' });
    expect(mockBuild.mock.calls[0][0].banner).toEqual({ js: '// preamble' });
  });

  it('sets no banner by default', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);
    expect(mockBuild.mock.calls[0][0].banner).toBeUndefined();
  });

  it('should default target to node22', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.target).toBe('node22');
  });

  it('should respect config.esbuild.target', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      esbuild: { target: 'node18' },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.target).toBe('node18');
  });

  it('should include DEFAULT_EXTERNALS + nativeAddons + esbuild.external in non-selfContained mode', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      dependencies: { nativeAddons: ['sharp'] },
      esbuild: { external: ['custom-pkg'] },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.external).toContain('better-sqlite3');
    expect(buildArgs.external).toContain('fsevents');
    expect(buildArgs.external).toContain('@swc/core');
    expect(buildArgs.external).toContain('esbuild');
    expect(buildArgs.external).toContain('sharp');
    expect(buildArgs.external).toContain('custom-pkg');
  });

  it('should omit config.esbuild.external in selfContained mode', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      dependencies: { nativeAddons: ['sharp'] },
      esbuild: { external: ['custom-pkg'] },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config, { selfContained: true });

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.external).toContain('better-sqlite3');
    expect(buildArgs.external).toContain('fsevents');
    expect(buildArgs.external).toContain('sharp');
    expect(buildArgs.external).not.toContain('custom-pkg');
  });

  // #679 — an SEA binary resolves a bare require() against Node's built-ins only:
  // `--sea` binaries died with "No such built-in module: reflect-metadata".
  it('inlines FrontMCP runtime packages in selfContained mode', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      esbuild: { external: ['@frontmcp/sdk'] },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config, { selfContained: true });

    const buildArgs = mockBuild.mock.calls[0][0];
    for (const pkg of ['@frontmcp/sdk', '@frontmcp/di', '@frontmcp/utils', '@frontmcp/auth', 'reflect-metadata']) {
      expect(buildArgs.external).not.toContain(pkg);
    }
    expect(buildArgs.external).toContain('better-sqlite3');
    expect(buildArgs.external).toContain('fsevents');
  });

  it('keeps FrontMCP runtime packages external by default', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.external).toContain('@frontmcp/sdk');
    expect(buildArgs.external).toContain('reflect-metadata');
  });

  it.each([false, true])('treats skill-bundles as the packages that depend on it, selfContained: %s', async (selfContained) => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig, { selfContained });

    const { external } = mockBuild.mock.calls[0][0];
    expect(external.includes('@frontmcp/skill-bundles')).toBe(!selfContained);
    expect(external.includes('@frontmcp/adapters')).toBe(!selfContained);
  });

  type ResolveArgs = { path: string; resolveDir: string; kind?: string; importer?: string; pluginData?: unknown };

  /** The filter and callback optionalPeersPlugin() registers, on a build whose resolve() finds what `found` accepts. */
  function optionalPeersResolver(found: (request: string, resolveDir: string) => boolean = () => true) {
    let registered: { filter: RegExp; callback: (args: ResolveArgs) => Promise<unknown> } | undefined;
    const resolve = jest.fn(async (request: string, options: { resolveDir: string }) => ({
      errors: found(request, options.resolveDir) ? [] : [{ text: `Could not resolve "${request}"` }],
    }));
    optionalPeersPlugin().setup({
      onResolve: (options: { filter: RegExp }, callback: (args: ResolveArgs) => Promise<unknown>) => {
        registered = { filter: options.filter, callback };
      },
      resolve,
    } as never);
    if (!registered) throw new Error('optionalPeersPlugin registered no onResolve');
    return { ...registered, resolve };
  }

  it('bundles an optional peer esbuild resolves from the importing file, a runtime require elsewhere (#642)', async () => {
    const nested = '/project/node_modules/tool-dep';
    const { callback, resolve } = optionalPeersResolver((_request, resolveDir) => resolveDir === nested);
    const args = { kind: 'require-call', importer: `${nested}/index.js` };

    await expect(callback({ ...args, path: 'openai', resolveDir: nested })).resolves.toBeUndefined();
    await expect(callback({ ...args, path: 'openai', resolveDir: '/project/src' })).resolves.toEqual({
      path: 'openai',
      external: true,
    });
    expect(resolve).toHaveBeenCalledWith('openai', {
      ...args,
      resolveDir: nested,
      pluginData: { 'frontmcp-optional-peer-probe': true },
    });
  });

  it('handles every optional peer and its subpaths, and leaves other imports and its own probe to esbuild (#642)', async () => {
    const { filter, callback, resolve } = optionalPeersResolver(() => false);

    for (const name of OPTIONAL_RUNTIME_PEERS) {
      await expect(callback({ path: name, resolveDir: '/p' })).resolves.toEqual({ path: name, external: true });
      await expect(callback({ path: `${name}/sub`, resolveDir: '/p' })).resolves.toEqual({
        path: `${name}/sub`,
        external: true,
      });
    }
    resolve.mockClear();
    await expect(callback({ path: 'openai-extra', resolveDir: '/p' })).resolves.toBeUndefined();
    await expect(callback({ path: 'vendor/openai', resolveDir: '/p' })).resolves.toBeUndefined();
    const probe = { 'frontmcp-optional-peer-probe': true };
    await expect(callback({ path: 'openai', resolveDir: '/p', pluginData: probe })).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
    expect(['./local', '/abs/path', 'openai', '@scope/pkg'].map((request) => filter.test(request))).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('decides the optional peers with the plugin in both modes, not the externals (#642)', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig, { selfContained: true });
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);
    for (const [args] of mockBuild.mock.calls) {
      expect(args.plugins.map((plugin: { name: string }) => plugin.name)).toContain('frontmcp-optional-peers');
      // @frontmcp/storage-sqlite stays in the defaults for its native addon; the others are the plugin's to decide
      for (const name of ['openai', '@frontmcp/host-express', 'ioredis']) expect(args.external).not.toContain(name);
    }
  });

  it('should respect minify option from config', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      esbuild: { minify: true },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.minify).toBe(true);
  });

  it('should default minify to false when not configured', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.minify).toBe(false);
  });

  it('should respect define option from config', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      esbuild: { define: { 'process.env.NODE_ENV': '"production"' } },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.define).toEqual({ 'process.env.NODE_ENV': '"production"' });
  });

  it('should return bundlePath and bundleSize from statSync', async () => {
    mockStatSync.mockReturnValue({ size: 99999 });

    const result = await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    expect(result.bundlePath).toBe(path.join('/tmp/out', 'my-app.bundle.js'));
    expect(result.bundleSize).toBe(99999);
  });

  it('should enable keepNames and treeShaking', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.keepNames).toBe(true);
    expect(buildArgs.treeShaking).toBe(true);
  });

  it('should set metafile to true and logLevel to warning', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.metafile).toBe(true);
    expect(buildArgs.logLevel).toBe('warning');
  });

  it('should disable sourcemap', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.sourcemap).toBe(false);
  });

  it('should handle nativeAddons without esbuild.external', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      dependencies: { nativeAddons: ['canvas'] },
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.external).toContain('canvas');
  });

  it('should handle dependencies object without nativeAddons', async () => {
    const config: FrontmcpExecConfig = {
      ...defaultConfig,
      dependencies: {},
    };

    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', config);

    const buildArgs = mockBuild.mock.calls[0][0];
    // Should still include DEFAULT_EXTERNALS
    expect(buildArgs.external).toContain('better-sqlite3');
    expect(buildArgs.external).toContain('esbuild');
  });

  it('should handle selfContained with no dependencies at all', async () => {
    await bundleWithEsbuild('/tmp/entry.js', '/tmp/out', defaultConfig, { selfContained: true });

    const buildArgs = mockBuild.mock.calls[0][0];
    expect(buildArgs.external).toContain('better-sqlite3');
    expect(buildArgs.external).not.toContain(undefined);
  });
});

describe('formatSize', () => {
  it('should format bytes', () => {
    expect(formatSize(500)).toBe('500 B');
  });

  it('should format zero bytes', () => {
    expect(formatSize(0)).toBe('0 B');
  });

  it('should format exactly 1024 bytes as KB', () => {
    expect(formatSize(1024)).toBe('1.0 KB');
  });

  it('should format kilobytes', () => {
    expect(formatSize(2048)).toBe('2.0 KB');
  });

  it('should format exactly 1 MB', () => {
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
  });

  it('should format megabytes', () => {
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('bundleWithEsbuild - esbuild not installed', () => {
  it('should throw when esbuild is not installed', async () => {
    jest.resetModules();
    jest.doMock('esbuild', () => { throw new Error('Cannot find module'); }, { virtual: true });

    const mod = require('../esbuild-bundler');

    await expect(mod.bundleWithEsbuild('/tmp/entry.js', '/tmp/out', { name: 'test' }))
      .rejects.toThrow('esbuild is required');
  });
});
