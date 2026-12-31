/**
 * @file esm-module-loader.ts
 * @description Core engine for dynamically loading npm packages.
 *
 * Supports two runtime environments:
 * - **Node.js**: fetch → cache to disk → import() from file:// URL
 * - **Browser**: fetch → in-memory cache → evaluate via Function constructor
 */

import { isNode, readTextWithLimit, sha256Hex, shownAddress, withShownAddresses } from '@frontmcp/utils';

import { importComputed } from '#import-computed';

import { type FrontMcpLogger } from '../common';
import { EsmCacheError, EsmManifestInvalidError, EsmPackageLoadError } from '../errors/esm.errors';
import { resolveRegistryToken, type EsmRegistryAuth } from './esm-auth.types';
import { type EsmCacheEntry, type EsmCacheManager } from './esm-cache';
import { normalizeEsmExport, optionsNotLoaded, type FrontMcpPackageManifest } from './esm-manifest';
import { fetchPackage } from './package-address';
import {
  applyImportMap,
  buildEsmShUrl,
  ESM_SH_BASE_URL,
  importMapPackages,
  type ParsedPackageSpecifier,
} from './package-specifier';
import { MAX_PACKAGE_ANSWER_BYTES, VersionResolver } from './version-resolver';

/** Where this process writes the ESM bundles it imports from source text (Node.js), made on first use. */
let moduleDirectory: Promise<string> | undefined;

/** Bundle downloads in progress in this process, so parallel loads of one version fetch, cache and import it once. */
const bundleImportsInFlight = new Map<string, Promise<unknown>>();

/**
 * Result of loading an ESM package.
 */
export interface EsmLoadResult {
  /** Normalized package manifest with primitives */
  manifest: FrontMcpPackageManifest;
  /** Concrete version that was loaded */
  resolvedVersion: string;
  /** Whether the bundle came from cache or network */
  source: 'cache' | 'network';
  /** Timestamp when the load completed */
  loadedAt: number;
  /** The raw module export (for direct access to classes/functions) */
  rawModule: unknown;
}

/**
 * Options for the ESM module loader.
 */
export interface EsmModuleLoaderOptions {
  /** Cache manager for storing ESM bundles */
  cache: EsmCacheManager;
  /** Authentication for private registries */
  registryAuth?: EsmRegistryAuth;
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;
  /** Logger instance */
  logger?: FrontMcpLogger;
  /** Custom ESM CDN base URL; bundle downloads from it carry the `registryAuth` token */
  esmBaseUrl?: string;
  /** Import map: the bundle's imports of these specifiers are rewritten to their targets */
  importMap?: Record<string, string>;
}

/**
 * Whether `content` uses ESM `export` / `import` syntax at the start of a line.
 * Spaces before the keyword stay on its line, so no two line starts scan the same spaces.
 */
export function looksLikeEsmSource(content: string): boolean {
  return /^[^\S\n\r\u2028\u2029]*(?:export|import)\s/m.test(content);
}

/**
 * Core ESM module loader.
 *
 * Loads npm packages dynamically at runtime:
 * 1. Resolves semver range to concrete version via npm registry
 * 2. Checks cache for the resolved version (in-memory + disk)
 * 3. On cache miss, fetches the bundle from esm.sh (or custom CDN)
 * 4. Caches the bundle (disk in Node.js, in-memory in browser)
 * 5. Evaluates the module (import() in Node.js, Function constructor in browser)
 * 6. Normalizes the module export into a FrontMcpPackageManifest
 */
export class EsmModuleLoader {
  private readonly cache: EsmCacheManager;
  private readonly versionResolver: VersionResolver;
  private readonly registryAuth?: EsmRegistryAuth;
  private readonly timeout: number;
  private readonly logger?: FrontMcpLogger;
  private readonly esmBaseUrl?: string;
  private readonly importMap: Record<string, string>;

  constructor(options: EsmModuleLoaderOptions) {
    this.cache = options.cache;
    this.timeout = options.timeout ?? 30000;
    this.logger = options.logger;
    this.esmBaseUrl = options.esmBaseUrl;
    this.importMap = options.importMap ?? {};
    this.registryAuth = options.registryAuth;
    this.versionResolver = new VersionResolver({
      registryAuth: options.registryAuth,
      timeout: options.timeout,
    });
  }

  /**
   * Load an npm package and return its normalized manifest.
   *
   * @param specifier - Parsed package specifier
   * @returns Load result with manifest and metadata
   */
  async load(specifier: ParsedPackageSpecifier): Promise<EsmLoadResult> {
    this.logger?.debug(`Loading ESM package: ${specifier.fullName}@${specifier.range}`);

    // Step 1: Resolve semver range to concrete version
    const resolvedVersion = await this.resolveVersion(specifier);
    this.logger?.debug(`Resolved ${specifier.fullName}@${specifier.range} → ${resolvedVersion}`);

    // Step 2: Check cache
    const cacheVersion = this.cacheVersionOf(resolvedVersion);
    const cached = await this.cache.get(specifier.fullName, cacheVersion);
    if (cached) {
      this.logger?.debug(`Cache hit for ${specifier.fullName}@${resolvedVersion}`);
      return this.loadFromCache(cached, specifier, resolvedVersion);
    }

    // Step 3: Fetch from the bundle server
    this.logger?.debug(
      `Cache miss, fetching ${specifier.fullName}@${resolvedVersion} from ${shownAddress(this.bundleServer)}`,
    );
    return this.fetchAndCache(specifier, resolvedVersion, cacheVersion);
  }

  /** The version a bundle is cached under: apart per server it comes from, and per import map that rewrites it. */
  private cacheVersionOf(resolvedVersion: string): string {
    const entries = Object.entries(this.importMap).sort(([a], [b]) => a.localeCompare(b));
    return `${resolvedVersion}+${sha256Hex(JSON.stringify([this.bundleServer, entries])).slice(0, 16)}`;
  }

  /** The manifest of `rawModule`, or an {@link EsmManifestInvalidError} naming the package. */
  private manifestOf(rawModule: unknown, specifier: ParsedPackageSpecifier): FrontMcpPackageManifest {
    let manifest: FrontMcpPackageManifest;
    try {
      manifest = normalizeEsmExport(rawModule);
    } catch (error) {
      throw new EsmManifestInvalidError(specifier.fullName, (error as Error).message);
    }
    const left = optionsNotLoaded(rawModule);
    if (left.length > 0) {
      this.logger?.warn(
        `The package ${specifier.fullName} declares ${left.join(', ')}, which a loaded package does not apply: its ` +
          `entries run without them. Declare what they need on this server.`,
      );
    }
    return manifest;
  }

  /**
   * Resolve a package specifier's range to a concrete version.
   */
  async resolveVersion(specifier: ParsedPackageSpecifier): Promise<string> {
    const result = await this.versionResolver.resolve(specifier);
    return result.resolvedVersion;
  }

  /**
   * Load a module from a cached bundle.
   */
  private async loadFromCache(
    entry: EsmCacheEntry,
    specifier: ParsedPackageSpecifier,
    resolvedVersion: string,
  ): Promise<EsmLoadResult> {
    let rawModule: unknown;

    if (entry.bundlePath) {
      // In Node.js, always prefer the cached file so ESM stays native and CJS uses
      // the same disk bridge that Jest and regular import() both understand.
      try {
        rawModule = await this.importFromPath(entry.bundlePath);
      } catch (error) {
        if (!entry.bundleContent) {
          throw error;
        }

        // If the disk artifact disappears after a warm cache hit, fall back to the
        // in-memory copy instead of failing the whole load.
        this.logger?.debug(
          `importFromPath failed for ${entry.bundlePath}, falling back to in-memory bundle: ${(error as Error).message}`,
        );
        rawModule = await this.importBundle(entry.bundleContent);
      }
    } else if (entry.bundleContent) {
      // Browser mode or in-memory-only fallback
      rawModule = await this.importBundle(entry.bundleContent);
    } else {
      throw new EsmCacheError('read', entry.packageName, new Error('the cached bundle has no importable content'));
    }

    const manifest = this.manifestOf(rawModule, specifier);

    return {
      manifest,
      resolvedVersion,
      source: 'cache',
      loadedAt: Date.now(),
      rawModule,
    };
  }

  /**
   * Fetch ESM bundle from esm.sh, cache it, and load it.
   */
  private async fetchAndCache(
    specifier: ParsedPackageSpecifier,
    resolvedVersion: string,
    cacheVersion: string,
  ): Promise<EsmLoadResult> {
    let rawModule: unknown;
    try {
      rawModule = await this.fetchAndImportOnce(specifier, resolvedVersion, cacheVersion);
    } catch (error) {
      if (error instanceof EsmCacheError) throw error;
      throw new EsmPackageLoadError(specifier.fullName, resolvedVersion, error as Error);
    }

    const manifest = this.manifestOf(rawModule, specifier);

    this.logger?.info(`Loaded ${specifier.fullName}@${resolvedVersion} from ${shownAddress(this.bundleServer)}`);

    return {
      manifest,
      resolvedVersion,
      source: 'network',
      loadedAt: Date.now(),
      rawModule,
    };
  }

  /** Joins a download of the same bundle, with the same import map and credentials, already in progress. */
  private fetchAndImportOnce(
    specifier: ParsedPackageSpecifier,
    resolvedVersion: string,
    cacheVersion: string,
  ): Promise<unknown> {
    const url = buildEsmShUrl(specifier, resolvedVersion, {
      baseUrl: this.esmBaseUrl,
      bundle: true,
      external: importMapPackages(this.importMap),
    });
    const key = sha256Hex(JSON.stringify([url, cacheVersion, this.bundleHeaders() ?? null]));

    let pending = bundleImportsInFlight.get(key);
    if (!pending) {
      pending = this.fetchAndImport(specifier, resolvedVersion, cacheVersion, url).finally(() => {
        bundleImportsInFlight.delete(key);
      });
      bundleImportsInFlight.set(key, pending);
    }
    return pending;
  }

  private async fetchAndImport(
    specifier: ParsedPackageSpecifier,
    resolvedVersion: string,
    cacheVersion: string,
    url: string,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    let response: Response;
    let bundle: string | undefined;
    try {
      response = await fetchPackage(url, {
        headers: this.bundleHeaders(),
        signal: controller.signal,
      });
      bundle = response.ok ? await readTextWithLimit(response, MAX_PACKAGE_ANSWER_BYTES) : undefined;
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        throw new Error(
          `Timeout fetching ESM bundle for "${specifier.fullName}@${resolvedVersion}" after ${this.timeout}ms`,
          { cause: error },
        );
      }
      const { message } = error as Error;
      const reason = withShownAddresses(message);
      throw new Error(
        `Failed to fetch ESM bundle for "${specifier.fullName}@${resolvedVersion}": ${reason}`,
        reason === message ? { cause: error } : undefined,
      );
    } finally {
      clearTimeout(timeoutId);
      controller.abort();
    }

    if (bundle === undefined) {
      throw new Error(
        `${shownAddress(this.bundleServer)} returned ${response.status} for "${specifier.fullName}@${resolvedVersion}": ${response.statusText}`,
      );
    }

    const bundleContent = applyImportMap(bundle, this.importMap);
    const etag = response.headers.get('etag') ?? undefined;

    // Cache the bundle (disk + memory in Node.js, memory-only in browser)
    const entry = await this.cache.put(specifier.fullName, cacheVersion, bundleContent, url, etag);

    return entry.bundlePath ? this.importFromPath(entry.bundlePath) : this.importBundle(bundleContent);
  }

  /** Where bundles are downloaded from: the loader `url`, else esm.sh. */
  private get bundleServer(): string {
    return this.esmBaseUrl ?? ESM_SH_BASE_URL;
  }

  /** The token goes with a bundle download from the configured loader `url`, never to the default esm.sh. */
  private bundleHeaders(): Record<string, string> | undefined {
    const token = this.esmBaseUrl ? resolveRegistryToken(this.registryAuth) : undefined;
    return token ? { Authorization: `Bearer ${token}` } : undefined;
  }

  /**
   * Import a bundle from a local file path (Node.js only).
   * Uses dynamic import with file:// URL for cross-platform compatibility.
   */
  private async importFromPath(filePath: string): Promise<unknown> {
    const { pathToFileURL } = require('node:url') as typeof import('node:url');
    // NO cache-busting query. The disk cache path is keyed by package@version,
    // server and import map (see cacheVersionOf), so the same path
    // always holds the same content and reusing Node's ESM module cache is
    // correct; a new version resolves to a new path and is imported fresh.
    //
    // A `?t=${Date.now()}` here made every import a UNIQUE URL. Node's internal
    // ESM module registry is keyed by full URL and is never garbage-collected,
    // so under VersionPoller-driven reloads a long-running server leaked one
    // retained module per reload (unbounded heap growth) for no benefit.
    return importComputed(pathToFileURL(filePath).href);
  }

  /**
   * Import a bundle from its source text.
   * Detects ESM vs CJS and uses the appropriate evaluation strategy.
   */
  private async importBundle(bundleContent: string): Promise<unknown> {
    if (this.looksLikeEsm(bundleContent)) {
      return this.importEsmBundle(bundleContent);
    }
    // CJS path: Function constructor with module/exports scope
    const module = { exports: {} as Record<string, unknown> };
    const fn = new Function('module', 'exports', bundleContent);
    fn(module, module.exports);
    return module.exports;
  }

  /**
   * Heuristic: content uses ESM export/import syntax at line boundaries.
   */
  private looksLikeEsm(content: string): boolean {
    return looksLikeEsmSource(content);
  }

  /**
   * Import ESM content via Blob URL (browser) or temp file (Node.js).
   */
  private async importEsmBundle(bundleContent: string): Promise<unknown> {
    // Browser: Blob + URL.createObjectURL + dynamic import (Node has both, but cannot import a blob: URL)
    if (!isNode() && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
      const blob = new Blob([bundleContent], { type: 'text/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        return await importComputed(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    // Node.js: write to a CONTENT-ADDRESSED temp file and use native import().
    // The filename is the bundle's SHA-256, so identical content always maps to
    // the same module URL — Node's ESM registry (never GC'd) keeps ONE entry per
    // distinct bundle rather than leaking a fresh entry on every reload, and a
    // re-import of unchanged content is a no-op write + cached module.
    //
    // The file is intentionally NOT deleted: it's a small content cache (bounded
    // by distinct bundle contents; the OS reclaims tmp on reboot), and deleting
    // it after import previously (a) added write/delete churn per call and
    // (b) still leaked the registry entry via the old `?t=${Date.now()}`.
    //
    // This branch is only the fallback for when the version-keyed disk cache
    // artifact is unavailable; the primary path imports that file directly.
    const { fileExists, mkdtemp, sha256Hex, writeFileAtomic } = await import('@frontmcp/utils');
    const nodePath = require('node:path') as typeof import('node:path');
    const nodeOs = require('node:os') as typeof import('node:os');
    const { pathToFileURL } = require('node:url') as typeof import('node:url');

    // This process's own owner-only folder, named so that no other user of the machine can guess or fill it
    moduleDirectory ??= mkdtemp(nodePath.join(nodeOs.tmpdir(), 'frontmcp-esm-modules-')).catch((error: unknown) => {
      moduleDirectory = undefined;
      throw error;
    });
    const tempPath = nodePath.join(await moduleDirectory, `${sha256Hex(bundleContent)}.mjs`);
    if (!(await fileExists(tempPath))) {
      await writeFileAtomic(tempPath, bundleContent);
    }
    return importComputed(pathToFileURL(tempPath).href);
  }
}
