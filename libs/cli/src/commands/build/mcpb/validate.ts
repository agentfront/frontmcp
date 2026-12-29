/**
 * Validate a `.mcpb` archive against the subset of MCPB v0.3 that FrontMCP
 * emits. Surfaces problems clients would hit when loading the bundle.
 *
 * Checks performed:
 *   1. Archive opens as a zip
 *   2. `manifest.json` exists and parses as JSON
 *   3. Manifest matches `mcpbManifestSchema`
 *   4. `server.entry_point` resolves to an entry inside the archive
 *   5. Every `${user_config.KEY}` reference declares matching user_config[KEY]
 *   6. Only allow-listed variables appear in substitutions
 *   7. `manifest.icon` file exists when referenced
 *   8. No zip-slip (normalized entry names escaping the archive root)
 *   9. Warnings on large archives and absolute-path args
 *  10. Every package the server entry requires outside a try/catch is a Node
 *      built-in or shipped in a node_modules/ folder above the entry (else it
 *      fails at that require()); packages FrontMCP loads only when a feature is
 *      configured are warnings
 *  11. Neither does any SEA binary under `bin/` — an SEA binary resolves a bare
 *      `require()` against Node's built-in modules only (#679)
 */

import * as fs from 'fs';
import { isBuiltin } from 'module';
import * as os from 'os';
import * as path from 'path';
import type { Entry, ZipFile } from 'yauzl';
import { mkdtemp, rm } from '@frontmcp/utils';
import { OPTIONAL_PEER_PACKAGES } from '../exec/esbuild-bundler';
import { mcpbManifestSchema, type McpbManifest, type McpbMcpConfig } from './manifest';
import {
  ALLOWED_SUBSTITUTION_VARS,
  ARCHIVE_SIZE_ERROR,
  ARCHIVE_SIZE_WARN,
  DEFAULT_PLATFORMS,
  USER_CONFIG_PREFIX,
} from './constants';

export interface ValidateResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest?: McpbManifest;
  entries?: string[];
  /** Archive size in bytes. */
  size?: number;
}

/** Validate a `.mcpb` archive at the given path. */
export async function validateMcpb(archivePath: string): Promise<ValidateResult> {
  const result: ValidateResult = { ok: false, errors: [], warnings: [] };

  let archive: RawArchive;
  try {
    archive = await readArchive(archivePath);
  } catch (err) {
    result.errors.push(`Cannot open archive: ${(err as Error).message}`);
    return result;
  }

  result.entries = archive.entries;
  result.size = archive.size;

  if (archive.size > ARCHIVE_SIZE_ERROR) {
    result.warnings.push(
      `Archive is ${(archive.size / 1024 / 1024).toFixed(1)} MB — consider trimming the server's dependencies or native addons, or dropping --sea`,
    );
  } else if (archive.size > ARCHIVE_SIZE_WARN) {
    result.warnings.push(`Archive is ${(archive.size / 1024 / 1024).toFixed(1)} MB`);
  }

  // Zip-slip: flag entries that escape the archive root.
  // Substring-matching `..` would false-positive on legit names like `foo..bar`,
  // so we normalize and check for literal `..` segments plus absolute paths.
  for (const entry of archive.entries) {
    if (isUnsafeArchivePath(entry)) {
      result.errors.push(`Zip-slip risk: entry "${entry}"`);
    }
  }

  if (!archive.manifestRaw) {
    result.errors.push('manifest.json is missing from the archive root');
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(archive.manifestRaw);
  } catch (err) {
    result.errors.push(`manifest.json is not valid JSON: ${(err as Error).message}`);
    return result;
  }

  const schemaResult = mcpbManifestSchema.safeParse(parsed);
  if (!schemaResult.success) {
    const issues = schemaResult.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    result.errors.push(`manifest.json fails schema: ${issues}`);
    return result;
  }

  const manifest = schemaResult.data as McpbManifest;
  result.manifest = manifest;

  // entry_point must live in the archive
  if (!archive.entries.includes(manifest.server.entry_point)) {
    result.errors.push(
      `server.entry_point "${manifest.server.entry_point}" is not present in the archive`,
    );
  }

  await checkServerRuntime(manifest.server.entry_point, archive, result);

  // Variable substitution + user_config cross-check
  checkMcpConfig(manifest.server.mcp_config, manifest.user_config, result);

  // Icon existence
  if (manifest.icon && !archive.entries.includes(manifest.icon)) {
    result.errors.push(`icon "${manifest.icon}" is not present in the archive`);
  }

  // Binary references declared via platform_overrides must exist
  const overrides = manifest.server.mcp_config.platform_overrides || {};
  for (const [platform, cfg] of Object.entries(overrides)) {
    if (!(DEFAULT_PLATFORMS as readonly string[]).includes(platform)) {
      result.warnings.push(
        `platform_overrides["${platform}"] is never used: MCPB hosts look up platform_overrides by OS (${DEFAULT_PLATFORMS.join(', ')})`,
      );
    }
    const cmd = cfg.command;
    const entryName = stripDirname(cmd);
    if (entryName && !archive.entries.includes(entryName)) {
      result.errors.push(
        `platform_overrides["${platform}"].command points to "${entryName}" which is not in the archive`,
      );
    }
  }

  for (const [binary, packages] of Object.entries(archive.binaryRequires ?? {})) {
    for (const pkg of packages) {
      result.errors.push(
        `${binary} requires "${pkg}", which a single-executable binary cannot load (it resolves only Node's built-in modules) — the binary dies at start-up. Rebuild with \`frontmcp build --target mcpb --sea\` so runtime packages are bundled into it`,
      );
    }
  }

  result.ok = result.errors.length === 0;
  return result;
}

// Packages the server needs at runtime. Node cannot resolve them from inside a
// `.mcpb` (there is no node_modules), so they must be inlined into the bundle.
const REQUIRED_INLINE_PACKAGES = ['@frontmcp/sdk', '@frontmcp/di', '@frontmcp/utils', '@frontmcp/auth', 'reflect-metadata'];

/** `require("<pkg>")` / `require('<pkg>/sub')` for each runtime package. */
const RUNTIME_REQUIRE_PATTERNS = REQUIRED_INLINE_PACKAGES.map((pkg) => {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return { pkg, pattern: new RegExp(`require\\((["'])${escaped}(?:/[^"']*)?\\1\\)`) };
});

/** Longest text a runtime `require()` can span — the overlap kept between chunks. */
const REQUIRE_SCAN_OVERLAP = 256;

/** Runtime packages `text` requires. */
export function findRuntimeRequires(text: string): string[] {
  return RUNTIME_REQUIRE_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ pkg }) => pkg);
}

/** Incremental {@link findRuntimeRequires} over a binary streamed in chunks. */
export function createRuntimeRequireScanner(): { push(chunk: Buffer): void; found(): string[] } {
  const found = new Set<string>();
  let tail = '';
  return {
    push(chunk) {
      // latin1 maps every byte to one char, so the JS source embedded in a
      // binary survives intact and offsets stay byte-aligned.
      const text = tail + chunk.toString('latin1');
      for (const pkg of findRuntimeRequires(text)) found.add(pkg);
      tail = text.slice(-REQUIRE_SCAN_OVERLAP);
    },
    found: () => REQUIRED_INLINE_PACKAGES.filter((pkg) => found.has(pkg)),
  };
}

/** Optional packages FrontMCP's runtime requires only when a feature is configured, and that feature. */
const FRONTMCP_LAZY_FEATURES: Record<string, string> = {
  'better-sqlite3': 'SQLite storage',
  '@frontmcp/storage-sqlite': 'SQLite storage',
  '@upstash/redis': 'Upstash storage',
  '@frontmcp/observability': 'observability',
  '@enclave-vm/core': 'the CodeCall or Skilled OpenAPI plugin',
  esbuild: 'UI component transpiling',
};

function frontmcpLazyFeature(pkg: string): string | undefined {
  if (pkg.startsWith('@opentelemetry/')) return 'OpenTelemetry tracing';
  if (pkg in FRONTMCP_LAZY_FEATURES) return FRONTMCP_LAZY_FEATURES[pkg];
  return OPTIONAL_PEER_PACKAGES.includes(pkg) ? 'an optional FrontMCP feature' : undefined;
}

function packageNameOf(specifier: string): string {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

/** `<dir>/node_modules/` for the entry point's folder and each folder above it, up to the archive root. */
function nodeModulesDirsAbove(entryPoint: string): string[] {
  const dirs = ['node_modules/'];
  for (let dir = path.posix.dirname(entryPoint); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
    dirs.push(`${dir}/node_modules/`);
  }
  return dirs;
}

export interface ServerRequires {
  /** Packages required outside a try/catch that the archive doesn't ship and Node doesn't provide. */
  missing: string[];
  /** Packages FrontMCP requires only when a feature is configured, not shipped in the archive. */
  lazy: string[];
}

/** What `source` requires that the archive can't satisfy; esbuild ignores requires inside a try/catch. */
export async function findUnresolvedRequires(source: string, entries: string[], entryPoint: string): Promise<ServerRequires> {
  const esbuild = require('esbuild') as typeof import('esbuild');
  const shippedDirs = nodeModulesDirsAbove(entryPoint);
  const isShipped = (pkg: string) => entries.some((entry) => shippedDirs.some((dir) => entry.startsWith(`${dir}${pkg}/`)));
  const lazy = new Set<string>();
  const emptyResolveDir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-mcpb-validate-'));
  try {
    await esbuild.build({
      stdin: { contents: source, loader: 'js', resolveDir: emptyResolveDir },
      bundle: true,
      write: false,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      plugins: [
        {
          name: 'frontmcp-mcpb-archive-packages',
          setup(build) {
            build.onResolve({ filter: /^[^./]/ }, ({ path: specifier }) => {
              if (isBuiltin(specifier)) return { path: specifier, external: true };
              const pkg = packageNameOf(specifier);
              if (isShipped(pkg)) return { path: specifier, external: true };
              if (frontmcpLazyFeature(pkg) === undefined) return undefined;
              lazy.add(pkg);
              return { path: specifier, external: true };
            });
          },
        },
      ],
    });
    return { missing: [], lazy: [...lazy] };
  } catch (err) {
    const failures = (err as { errors?: Array<{ text: string }> }).errors ?? [];
    const unresolvedSpecifiers = failures
      .map((failure) => /^Could not resolve "([^"]+)"/.exec(failure.text)?.[1])
      .filter((specifier): specifier is string => specifier !== undefined);
    if (unresolvedSpecifiers.length === 0 || unresolvedSpecifiers.length < failures.length) throw err;
    return { missing: [...new Set(unresolvedSpecifiers.map(packageNameOf))], lazy: [...lazy] };
  } finally {
    await rm(emptyResolveDir, { recursive: true, force: true });
  }
}

async function checkServerRuntime(entryPoint: string, archive: RawArchive, result: ValidateResult): Promise<void> {
  const source = archive.serverFiles?.[entryPoint];
  if (source === undefined) return;
  let requires: ServerRequires;
  try {
    requires = await findUnresolvedRequires(source, archive.entries, entryPoint);
  } catch (err) {
    result.errors.push(`${entryPoint} could not be parsed: ${(err as Error).message}`);
    return;
  }
  for (const pkg of requires.missing) {
    result.errors.push(
      REQUIRED_INLINE_PACKAGES.includes(pkg)
        ? `${entryPoint} requires "${pkg}" but the archive does not ship it — the server cannot start. Rebuild with \`frontmcp build --target mcpb\` so runtime packages are bundled`
        : `${entryPoint} requires "${pkg}", which the archive does not ship and Node does not provide, so the server fails when it loads it. If it is a native addon, list it in build.dependencies.nativeAddons`,
    );
  }
  for (const pkg of requires.lazy) {
    result.warnings.push(
      `${entryPoint} requires "${pkg}", which FrontMCP loads only when ${frontmcpLazyFeature(pkg)} is configured; list it in build.dependencies.nativeAddons if your server uses it`,
    );
  }
}

function checkMcpConfig(
  cfg: McpbMcpConfig,
  userConfig: Record<string, unknown> | undefined,
  result: ValidateResult,
): void {
  const declared = new Set(Object.keys(userConfig ?? {}));
  const valuesToScan: string[] = [cfg.command, ...(cfg.args ?? [])];
  if (cfg.env) valuesToScan.push(...Object.values(cfg.env));
  for (const value of valuesToScan) {
    verifySubstitutions(value, declared, result);
    if (isAbsolutePath(value) && !value.startsWith('${__dirname}')) {
      result.warnings.push(`Absolute path in mcp_config: "${value}" — consider using \${__dirname}`);
    }
  }
  if (cfg.platform_overrides) {
    for (const [platform, nested] of Object.entries(cfg.platform_overrides)) {
      checkMcpConfig(nested, userConfig, result);
      void platform;
    }
  }
}

function verifySubstitutions(value: string, declared: Set<string>, result: ValidateResult): void {
  const re = /\$\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    const variable = match[1];
    if (variable.startsWith(USER_CONFIG_PREFIX)) {
      const key = variable.slice(USER_CONFIG_PREFIX.length);
      if (!declared.has(key)) {
        result.errors.push(`Unknown user_config reference: "${variable}"`);
      }
      continue;
    }
    if (!ALLOWED_SUBSTITUTION_VARS.has(variable)) {
      result.errors.push(`Unknown substitution variable: "\${${variable}}"`);
    }
  }
}

function isAbsolutePath(value: string): boolean {
  if (!value) return false;
  if (value.startsWith('/')) return true;
  return /^[a-zA-Z]:[\\/]/.test(value); // C:\ or C:/
}

/** Strip a leading ${__dirname}/ from a command path, returning the in-archive entry. */
function stripDirname(command: string): string | undefined {
  const prefix = '${__dirname}/';
  return command.startsWith(prefix) ? command.slice(prefix.length) : undefined;
}

interface RawArchive {
  entries: string[];
  manifestRaw?: string;
  size: number;
  /** Source of top-level `server/*.js` files, keyed by archive path. */
  serverFiles?: Record<string, string>;
  /** Runtime packages each `bin/<platform>/<file>` binary requires, keyed by archive path. */
  binaryRequires?: Record<string, string[]>;
}

const BINARY_ENTRY = /^bin\/[^/]+\/[^/]+$/;

/** Most bytes `manifest.json` and the `server/*.js` files may expand to together; they are held in memory to check. */
const MAX_BUFFERED_ENTRY_BYTES = 256 * 1024 * 1024;

function readArchive(archivePath: string): Promise<RawArchive> {
  const yauzl = require('yauzl') as typeof import('yauzl');
  // yauzl's ZipFile doesn't expose the archive byte size, so measure it
  // directly from disk. stat before open mirrors the error path for missing
  // files.
  const size = fs.statSync(archivePath).size;
  return new Promise<RawArchive>((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true }, (err: Error | null, zip: ZipFile | undefined) => {
      if (err || !zip) {
        reject(err || new Error('yauzl returned no handle'));
        return;
      }
      const entries: string[] = [];
      let manifestRaw: string | undefined;
      const serverFiles: Record<string, string> = {};
      const binaryRequires: Record<string, string[]> = {};
      let bufferedBytes = 0;
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        try {
          zip.close();
        } catch {
          // best-effort close — don't mask the original error
        }
        fn();
      };

      zip.readEntry();
      zip.on('entry', (entry: Entry) => {
        entries.push(entry.fileName);
        const isManifest = entry.fileName === 'manifest.json';
        const isServerScript = /^server\/[^/]+\.js$/.test(entry.fileName);
        if (BINARY_ENTRY.test(entry.fileName)) {
          // Binaries are large: scan them as they stream instead of buffering.
          zip.openReadStream(entry, (streamErr: Error | null, stream: NodeJS.ReadableStream | undefined) => {
            if (streamErr || !stream) {
              settle(() => reject(streamErr || new Error(`Failed to open ${entry.fileName}`)));
              return;
            }
            const scanner = createRuntimeRequireScanner();
            stream.on('data', (chunk: Buffer) => scanner.push(chunk));
            stream.on('end', () => {
              const found = scanner.found();
              if (found.length > 0) binaryRequires[entry.fileName] = found;
              zip.readEntry();
            });
            stream.on('error', (e: Error) => settle(() => reject(e)));
          });
        } else if (isManifest || isServerScript) {
          bufferedBytes += entry.uncompressedSize;
          if (bufferedBytes > MAX_BUFFERED_ENTRY_BYTES) {
            const limitMb = MAX_BUFFERED_ENTRY_BYTES / 1024 / 1024;
            settle(() =>
              reject(
                new Error(
                  `manifest.json and the server/*.js files expand to more than ${limitMb} MB (at ${entry.fileName}), more than validate reads into memory. An archive built by \`frontmcp build --target mcpb\` stays far below that`,
                ),
              ),
            );
            return;
          }
          zip.openReadStream(entry, (streamErr: Error | null, stream: NodeJS.ReadableStream | undefined) => {
            if (streamErr || !stream) {
              settle(() => reject(streamErr || new Error(`Failed to open ${entry.fileName}`)));
              return;
            }
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf-8');
              if (isManifest) manifestRaw = text;
              else serverFiles[entry.fileName] = text;
              zip.readEntry();
            });
            stream.on('error', (e: Error) => settle(() => reject(e)));
          });
        } else {
          zip.readEntry();
        }
      });
      zip.on('end', () => {
        settle(() => resolve({ entries, manifestRaw, size, serverFiles, binaryRequires }));
      });
      zip.on('error', (e: Error) => settle(() => reject(e)));
    });
  });
}

/**
 * A zip entry is unsafe if it uses an absolute path or any normalized segment
 * would let it escape the archive root (`..`). Backslashes are also rejected
 * so Windows-style paths can't bypass the POSIX check.
 */
function isUnsafeArchivePath(entry: string): boolean {
  if (!entry) return false;
  if (entry.startsWith('/') || entry.includes('\\')) return true;
  if (/^[a-zA-Z]:/.test(entry)) return true; // drive-letter absolute
  const normalized = path.posix.normalize(entry);
  if (normalized.startsWith('../') || normalized === '..') return true;
  return normalized.split('/').some((segment) => segment === '..');
}
