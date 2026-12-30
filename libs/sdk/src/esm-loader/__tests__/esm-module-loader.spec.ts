import { EsmCacheError, EsmManifestInvalidError, EsmPackageLoadError } from '../../errors/esm.errors';
import type { EsmCacheEntry, EsmCacheManager } from '../esm-cache';
import { normalizeEsmExport, optionsNotLoaded } from '../esm-manifest';
import { EsmModuleLoader } from '../esm-module-loader';
import { VersionResolver } from '../version-resolver';

// Mock VersionResolver
jest.mock('../version-resolver');

// Mock esm-manifest
jest.mock('../esm-manifest', () => ({
  normalizeEsmExport: jest.fn((mod: unknown) => mod),
  optionsNotLoaded: jest.fn(() => []),
}));

// Mock node:url
jest.mock('node:url', () => ({
  pathToFileURL: jest.fn((p: string) => ({ href: `file://${p}` })),
}));

describe('EsmModuleLoader', () => {
  let mockCache: jest.Mocked<EsmCacheManager>;
  let mockResolve: jest.Mock;
  let loader: EsmModuleLoader;

  const specifier = {
    scope: '@acme',
    name: 'tools',
    fullName: '@acme/tools',
    range: '^1.0.0',
    raw: '@acme/tools@^1.0.0',
  };

  beforeEach(() => {
    mockCache = {
      get: jest.fn(),
      put: jest.fn(),
      invalidate: jest.fn(),
      cleanup: jest.fn(),
      readBundle: jest.fn(),
    } as unknown as jest.Mocked<EsmCacheManager>;

    mockResolve = jest.fn();
    (VersionResolver as jest.MockedClass<typeof VersionResolver>).mockImplementation(
      () =>
        ({
          resolve: mockResolve,
        }) as unknown as VersionResolver,
    );

    loader = new EsmModuleLoader({ cache: mockCache });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('resolveVersion()', () => {
    it('delegates to VersionResolver', async () => {
      mockResolve.mockResolvedValue({
        resolvedVersion: '1.2.0',
        availableVersions: ['1.0.0', '1.2.0'],
      });

      const version = await loader.resolveVersion(specifier);
      expect(version).toBe('1.2.0');
      expect(mockResolve).toHaveBeenCalledWith(specifier);
    });
  });

  describe('load()', () => {
    const mockFetch = jest.fn();

    beforeEach(() => {
      (globalThis as unknown as { fetch: jest.Mock }).fetch = mockFetch;
      mockResolve.mockResolvedValue({
        resolvedVersion: '1.2.0',
        availableVersions: ['1.0.0', '1.2.0'],
      });
    });

    afterEach(() => {
      mockFetch.mockReset();
    });

    it('reads no bundle that is larger than 64 MiB', async () => {
      mockCache.get.mockResolvedValue(undefined);
      const headers = { 'content-length': String(64 * 1024 * 1024 + 1) };
      mockFetch.mockResolvedValue(new Response('module.exports = {}', { headers }));

      await expect(loader.load(specifier)).rejects.toThrow('exceeds the limit');
      expect(mockCache.put).not.toHaveBeenCalled();
    });

    it('returns from cache when hit (no fetch)', async () => {
      const cachedEntry: EsmCacheEntry = {
        packageUrl: 'https://esm.sh/@acme/tools@1.2.0?bundle',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.mjs',
      };

      mockCache.get.mockResolvedValue(cachedEntry);

      // Mock dynamic import for the cached file
      const mockModule = { name: '@acme/tools', version: '1.2.0', tools: [] };
      jest
        .spyOn(loader as unknown as { importFromPath: (p: string) => Promise<unknown> }, 'importFromPath' as never)
        .mockResolvedValue(mockModule as never);

      const result = await loader.load(specifier);

      expect(result.source).toBe('cache');
      expect(result.resolvedVersion).toBe('1.2.0');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('prefers the cached file path over in-memory bundle content in Node mode', async () => {
      const cachedEntry: EsmCacheEntry = {
        packageUrl: 'https://esm.sh/@acme/tools@1.2.0?bundle',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.cjs',
        bundleContent: 'module.exports = { default: { name: "stale" } };',
      };

      mockCache.get.mockResolvedValue(cachedEntry);

      const mockModule = { name: '@acme/tools', version: '1.2.0', tools: [] };
      const importFromPathSpy = jest
        .spyOn(loader as unknown as { importFromPath: (p: string) => Promise<unknown> }, 'importFromPath' as never)
        .mockResolvedValue(mockModule as never);
      const importBundleSpy = jest
        .spyOn(loader as unknown as { importBundle: (source: string) => Promise<unknown> }, 'importBundle' as never)
        .mockResolvedValue({ name: 'wrong-path' } as never);

      const result = await loader.load(specifier);

      expect(result.source).toBe('cache');
      expect(result.manifest.name).toBe('@acme/tools');
      expect(importFromPathSpy).toHaveBeenCalledWith('/tmp/cache/bundle.cjs');
      expect(importBundleSpy).not.toHaveBeenCalled();
    });

    it('falls back to in-memory bundle content when the cached file import fails', async () => {
      const cachedEntry: EsmCacheEntry = {
        packageUrl: 'https://esm.sh/@acme/tools@1.2.0?bundle',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.cjs',
        bundleContent: 'module.exports = { default: { name: "fallback" } };',
      };

      mockCache.get.mockResolvedValue(cachedEntry);

      const fallbackModule = { name: '@acme/tools', version: '1.2.0', tools: [] };
      const importFromPathSpy = jest
        .spyOn(loader as unknown as { importFromPath: (p: string) => Promise<unknown> }, 'importFromPath' as never)
        .mockRejectedValue(new Error('ENOENT') as never);
      const importBundleSpy = jest
        .spyOn(loader as unknown as { importBundle: (source: string) => Promise<unknown> }, 'importBundle' as never)
        .mockResolvedValue(fallbackModule as never);

      const result = await loader.load(specifier);

      expect(result.source).toBe('cache');
      expect(result.manifest.name).toBe('@acme/tools');
      expect(importFromPathSpy).toHaveBeenCalledWith('/tmp/cache/bundle.cjs');
      expect(importBundleSpy).toHaveBeenCalledWith(cachedEntry.bundleContent);
    });

    it('fetches from network on cache miss', async () => {
      mockCache.get.mockResolvedValue(undefined);

      const bundleContent = 'export default { name: "test", version: "1.0.0" }';
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => bundleContent,
        headers: { get: (key: string) => (key === 'etag' ? '"abc"' : null) },
      });

      const mockEntry: EsmCacheEntry = {
        packageUrl: 'url',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.mjs',
      };
      mockCache.put.mockResolvedValue(mockEntry);

      // Mock the private importFromPath method
      const mockModule = { name: '@acme/tools', version: '1.2.0', tools: [] };
      jest
        .spyOn(loader as unknown as Record<string, unknown>, 'importFromPath' as never)
        .mockResolvedValue(mockModule as never);

      const result = await loader.load(specifier);

      expect(result.source).toBe('network');
      expect(result.resolvedVersion).toBe('1.2.0');
      expect(mockCache.put).toHaveBeenCalledWith(
        '@acme/tools',
        expect.stringMatching(/^1\.2\.0\+[0-9a-f]{16}$/),
        bundleContent,
        expect.stringContaining('@acme/tools@1.2.0'),
        '"abc"',
      );
    });

    it('throws timeout error on fetch abort', async () => {
      mockCache.get.mockResolvedValue(undefined);
      mockFetch.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));

      await expect(loader.load(specifier)).rejects.toThrow('Timeout');
    });

    it('throws on non-ok fetch response', async () => {
      mockCache.get.mockResolvedValue(undefined);
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      });

      await expect(loader.load(specifier)).rejects.toThrow('https://esm.sh returned 500');
      await expect(loader.load(specifier)).rejects.toThrow(EsmPackageLoadError);
    });

    it('names the loader url, not esm.sh, when the bundle server refuses', async () => {
      mockCache.get.mockResolvedValue(undefined);
      mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });
      const customLoader = new EsmModuleLoader({ cache: mockCache, esmBaseUrl: 'https://esm.acme.example' });

      await expect(customLoader.load(specifier)).rejects.toThrow(
        'https://esm.acme.example returned 404 for "@acme/tools@1.2.0": Not Found',
      );
    });

    it('throws on generic fetch error', async () => {
      mockCache.get.mockResolvedValue(undefined);
      mockFetch.mockRejectedValue(new Error('connection refused'));

      await expect(loader.load(specifier)).rejects.toThrow('Failed to fetch ESM bundle');
    });

    it('uses custom esmBaseUrl in fetch URL', async () => {
      const customLoader = new EsmModuleLoader({
        cache: mockCache,
        esmBaseUrl: 'https://my-esm.example.com',
      });

      mockCache.get.mockResolvedValue(undefined);
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => 'export default {}',
        headers: { get: () => null },
      });

      const mockEntry: EsmCacheEntry = {
        packageUrl: 'url',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.mjs',
      };
      mockCache.put.mockResolvedValue(mockEntry);

      jest
        .spyOn(customLoader as unknown as Record<string, unknown>, 'importFromPath' as never)
        .mockResolvedValue({} as never);

      await customLoader.load(specifier);

      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).toContain('https://my-esm.example.com/');
    });

    describe('the registry token', () => {
      beforeEach(() => {
        mockCache.get.mockResolvedValue(undefined);
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          text: async () => 'export default {}',
          headers: { get: () => null },
        });
        mockCache.put.mockResolvedValue({
          packageUrl: 'url',
          packageName: '@acme/tools',
          resolvedVersion: '1.2.0',
          cachedAt: Date.now(),
          bundlePath: '/tmp/cache/bundle.mjs',
        });
      });

      async function bundleRequestOf(options: ConstructorParameters<typeof EsmModuleLoader>[0]) {
        const tokenLoader = new EsmModuleLoader(options);
        jest
          .spyOn(tokenLoader as unknown as Record<string, unknown>, 'importFromPath' as never)
          .mockResolvedValue({} as never);
        await tokenLoader.load(specifier);
        return mockFetch.mock.calls[0][1] as RequestInit;
      }

      it('goes with the bundle download from the loader url', async () => {
        const request = await bundleRequestOf({
          cache: mockCache,
          esmBaseUrl: 'https://esm.acme.example',
          registryAuth: { token: 'npm-token' },
        });

        expect(request.headers).toEqual({ Authorization: 'Bearer npm-token' });
      });

      it('is read from tokenEnvVar for the bundle download', async () => {
        process.env['ACME_BUNDLE_TOKEN'] = 'env-token';
        try {
          const request = await bundleRequestOf({
            cache: mockCache,
            esmBaseUrl: 'https://esm.acme.example',
            registryAuth: { tokenEnvVar: 'ACME_BUNDLE_TOKEN' },
          });

          expect(request.headers).toEqual({ Authorization: 'Bearer env-token' });
        } finally {
          delete process.env['ACME_BUNDLE_TOKEN'];
        }
      });

      it('is not sent to the default esm.sh', async () => {
        const request = await bundleRequestOf({ cache: mockCache, registryAuth: { token: 'npm-token' } });

        expect(request.headers).toBeUndefined();
      });
    });
  });

  describe('typed errors (#766)', () => {
    beforeEach(() => {
      mockResolve.mockResolvedValue({ resolvedVersion: '1.2.0', availableVersions: ['1.2.0'] });
    });

    it('names the package in an EsmManifestInvalidError when the export is not a manifest', async () => {
      mockCache.get.mockResolvedValue({
        packageUrl: 'https://esm.sh/@acme/tools@1.2.0?bundle',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.mjs',
      });
      jest
        .spyOn(loader as unknown as Record<string, unknown>, 'importFromPath' as never)
        .mockResolvedValue({} as never);
      (normalizeEsmExport as jest.Mock).mockImplementationOnce(() => {
        throw new Error('ESM module export must be an object');
      });

      const failure = loader.load(specifier);

      await expect(failure).rejects.toThrow(EsmManifestInvalidError);
      await expect(failure).rejects.toThrow('Invalid manifest in ESM package "@acme/tools"');
    });

    it('throws an EsmCacheError for a cached entry with nothing to import', async () => {
      mockCache.get.mockResolvedValue({
        packageUrl: 'https://esm.sh/@acme/tools@1.2.0?bundle',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '',
      });

      await expect(loader.load(specifier)).rejects.toThrow(EsmCacheError);
    });
  });

  describe('importMap (#766)', () => {
    const mapped = { zod: 'https://cdn.example.com/zod.mjs' };

    beforeEach(() => {
      mockResolve.mockResolvedValue({ resolvedVersion: '1.2.0', availableVersions: ['1.2.0'] });
      (globalThis as unknown as { fetch: jest.Mock }).fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => 'import{z}from"zod";export default {}',
        headers: { get: () => null },
      });
      mockCache.get.mockResolvedValue(undefined);
      mockCache.put.mockResolvedValue({
        packageUrl: 'url',
        packageName: '@acme/tools',
        resolvedVersion: '1.2.0',
        cachedAt: Date.now(),
        bundlePath: '/tmp/cache/bundle.mjs',
      });
    });

    it('fetches the bundle with the mapped packages external and caches it rewritten, apart from unmapped builds', async () => {
      const mapLoader = new EsmModuleLoader({ cache: mockCache, importMap: mapped });
      jest
        .spyOn(mapLoader as unknown as Record<string, unknown>, 'importFromPath' as never)
        .mockResolvedValue({} as never);

      const result = await mapLoader.load(specifier);

      const fetchMock = (globalThis as unknown as { fetch: jest.Mock }).fetch;
      expect(fetchMock.mock.calls[0][0]).toBe('https://esm.sh/@acme/tools@1.2.0?bundle&external=zod');
      const [, cacheVersion, content] = mockCache.put.mock.calls[0];
      expect(cacheVersion).toMatch(/^1\.2\.0\+[0-9a-f]{16}$/);
      expect(mockCache.get).toHaveBeenCalledWith('@acme/tools', cacheVersion);
      expect(content).toBe('import{z}from"https://cdn.example.com/zod.mjs";export default {}');
      expect(result.resolvedVersion).toBe('1.2.0');
    });
  });

  describe('load() from one server or another, and of a package that declares more than entries', () => {
    const load = async (options: Partial<ConstructorParameters<typeof EsmModuleLoader>[0]>) => {
      mockResolve.mockResolvedValue({ resolvedVersion: '1.2.0', availableVersions: ['1.2.0'] });
      mockCache.put.mockClear();
      const bundlePath = '/tmp/cache/bundle.mjs';
      mockCache.put.mockResolvedValue({ bundlePath } as EsmCacheEntry);
      jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('export default {}'));
      const from = new EsmModuleLoader({ cache: mockCache, ...options });
      jest.spyOn(from as unknown as { importFromPath(): Promise<unknown> }, 'importFromPath').mockResolvedValue({});
      await from.load(specifier);
      return mockCache.put.mock.calls[0][1];
    };

    it('caches a version once per server it is downloaded from', async () => {
      const urls = [undefined, 'http://127.0.0.1:4873', 'http://127.0.0.1:4874'];
      const cachedUnder: string[] = [];
      for (const esmBaseUrl of urls) cachedUnder.push(await load({ esmBaseUrl }));

      expect(new Set(cachedUnder).size).toBe(3);
      expect(await load({ esmBaseUrl: urls[1] })).toBe(cachedUnder[1]);
    });

    it('logs a warning that names what the package declares and a loaded package does not apply', async () => {
      const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      (optionsNotLoaded as jest.Mock).mockReturnValueOnce(['plugins', 'throttle']);

      await load({ logger: logger as never });
      await load({ logger: logger as never });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'The package @acme/tools declares plugins, throttle, which a loaded package does not apply',
        ),
      );
    });
  });

  describe('constructor options', () => {
    it('uses default timeout of 30000', () => {
      const l = new EsmModuleLoader({ cache: mockCache });
      expect(l).toBeInstanceOf(EsmModuleLoader);
    });

    it('accepts custom timeout', () => {
      const l = new EsmModuleLoader({ cache: mockCache, timeout: 5000 });
      expect(l).toBeInstanceOf(EsmModuleLoader);
    });

    it('accepts logger', () => {
      const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const l = new EsmModuleLoader({
        cache: mockCache,
        logger: logger as unknown as ConstructorParameters<typeof EsmModuleLoader>[0] extends { logger?: infer L }
          ? L
          : never,
      });
      expect(l).toBeInstanceOf(EsmModuleLoader);
    });
  });
});
