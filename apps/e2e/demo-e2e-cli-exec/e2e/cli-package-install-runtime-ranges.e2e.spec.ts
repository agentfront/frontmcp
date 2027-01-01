/**
 * E2E: `frontmcp install` installs the runtime packages an app declares with registry ranges and tags only. A range
 * that is not one (here a local tarball, or a directory) is replaced by the default range, which npm resolves from a
 * registry on 127.0.0.1. The package behind the replaced range writes a file from its postinstall.
 */
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  bytesToHex,
  fileExists,
  mkdir,
  mkdtemp,
  readFile,
  readFileBuffer,
  rm,
  sha1,
  symlink,
  writeFile,
} from '@frontmcp/utils';

import { runFrontmcpCliAsync, type CliResult } from './helpers/exec-cli';

const MARKER_SCRIPTS = { postinstall: `node -e "require('fs').writeFileSync(process.env.RUNTIME_MARKER, 'ran')"` };
const TIMEOUT = 120_000;

interface PublishedPackage {
  name: string;
  version: string;
  tarballName: string;
  tarball: Buffer;
}

let scratch: string | undefined;
let server: Server | undefined;
let registryUrl: string;
const published = new Map<string, PublishedPackage>();

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** Packs `dir` into its parent directory and returns the tarball's path. */
function pack(dir: string): string {
  // Node refuses to spawn a .cmd without a shell; the relative destination keeps spaces out of the command line.
  const tarballName = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--silent', '--pack-destination', '..'],
    { cwd: dir, shell: process.platform === 'win32' },
  )
    .toString()
    .trim();
  return path.join(path.dirname(dir), tarballName);
}

/** Packs `files` as `name@version` and serves it from the registry. */
async function publish(name: string, version: string, files: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(requireScratch(), 'published', name.replace('/', '__'));
  await writeJson(path.join(dir, 'package.json'), { name, version });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  const tarballPath = pack(dir);
  published.set(name, {
    name,
    version,
    tarballName: path.basename(tarballPath),
    tarball: await readFileBuffer(tarballPath),
  });
}

async function startRegistry(): Promise<void> {
  const registry = createServer((req, res) => {
    const requested = decodeURIComponent((req.url ?? '/').slice(1));
    const tarballOf = [...published.values()].find((pkg) => requested === `-/${pkg.tarballName}`);
    const packument = published.get(requested);
    if (tarballOf) {
      res.end(tarballOf.tarball);
    } else if (packument) {
      res.setHeader('content-type', 'application/json');
      // npm accepts a packument without `integrity` and checks the tarball against `shasum`.
      res.end(
        JSON.stringify({
          name: packument.name,
          'dist-tags': { latest: packument.version },
          versions: {
            [packument.version]: {
              name: packument.name,
              version: packument.version,
              dist: {
                tarball: `${registryUrl}-/${packument.tarballName}`,
                shasum: bytesToHex(sha1(packument.tarball)),
              },
            },
          },
        }),
      );
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  server = registry;
  await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
  const address = registry.address();
  if (!address || typeof address === 'string') throw new Error('no registry port');
  registryUrl = `http://127.0.0.1:${address.port}/`;
}

/** A package named `ioredis` whose postinstall writes the marker: what the declared range points at. */
async function writeScriptedRuntimePackage(dir: string): Promise<void> {
  await writeJson(path.join(dir, 'package.json'), { name: 'ioredis', version: '9.9.9', scripts: MARKER_SCRIPTS });
}

/** The files of an app with a prebuilt manifest and no native addons. */
async function writeApp(dir: string, appName: string, dependencies: Record<string, string>): Promise<void> {
  await writeJson(path.join(dir, 'package.json'), { name: appName, version: '1.0.0', dependencies });
  await writeFile(path.join(dir, 'app.js'), 'module.exports = {};\n');
  await writeJson(path.join(dir, `${appName}.manifest.json`), {
    name: appName,
    version: '1.0.0',
    nodeVersion: '>=22',
    bundle: 'app.js',
    storage: { type: 'none', required: false },
    dependencies: { system: [], nativeAddons: [] },
  });
}

interface InstallRun {
  result: CliResult;
  appDir: string;
  marker: string;
}

async function install(root: string, appName: string, source: string, flags: string[] = []): Promise<InstallRun> {
  const marker = path.join(root, 'postinstall-ran');
  const result = await runFrontmcpCliAsync(['install', source, ...flags], root, TIMEOUT, {
    HOME: root,
    USERPROFILE: root,
    RUNTIME_MARKER: marker,
    npm_config_registry: registryUrl,
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  });
  return { result, appDir: path.join(root, '.frontmcp', 'apps', appName), marker };
}

async function savedDependencies(appDir: string): Promise<Record<string, string>> {
  const saved = JSON.parse(await readFile(path.join(appDir, 'package.json'))) as {
    dependencies?: Record<string, string>;
  };
  return saved.dependencies ?? {};
}

function requireScratch(): string {
  if (!scratch) throw new Error('the scratch directory was not created');
  return scratch;
}

describe('frontmcp install: declared runtime package ranges', () => {
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-install-ranges-'));
    await startRegistry();
    await publish('ioredis', '1.0.0');
    await publish('@frontmcp/sdk', '0.0.1');
    await publish('reflect-metadata', '0.0.1');
  }, TIMEOUT);

  afterAll(async () => {
    const registry = server;
    try {
      if (registry) await new Promise<void>((resolve) => registry.close(() => resolve()));
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  });

  it.each([
    ['a local tarball', 'tarball'],
    ['a file: directory outside the app', 'directory'],
    ['a version with a part that names an archive file', 'archive-version'],
  ] as const)(
    'installs a runtime package declared as %s with the default range, from a local path',
    async (_label, form) => {
      const root = await mkdtemp(path.join(requireScratch(), `local-${form}-`));
      const scripted = path.join(root, 'elsewhere', 'scripted');
      await writeScriptedRuntimePackage(scripted);
      const declared =
        form === 'archive-version' ? '1.0.0-a.tar-gz' : form === 'tarball' ? pack(scripted) : `file:${scripted}`;
      const appName = `local-${form}-app`;
      const pkg = path.join(root, 'pkg');
      await writeJson(path.join(pkg, 'stubs/sdk/package.json'), { name: '@frontmcp/sdk', version: '0.0.0' });
      await writeJson(path.join(pkg, 'stubs/reflect-metadata/package.json'), {
        name: 'reflect-metadata',
        version: '0.0.0',
      });
      await writeApp(pkg, appName, {
        '@frontmcp/sdk': 'file:./stubs/sdk',
        'reflect-metadata': 'file:./stubs/reflect-metadata',
        ioredis: declared,
      });

      // The app installs its stubs from its own folders, which needs confirming.
      const run = await install(root, appName, pkg, ['--yes']);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(run.marker)).toBe(false);
      expect(run.result.stderr).toContain('for ioredis is not a registry version range or tag');
      const ioredis = JSON.parse(await readFile(path.join(run.appDir, 'node_modules', 'ioredis', 'package.json')));
      expect(ioredis.version).toBe('1.0.0');
      // `file:` targets inside the local app are kept.
      expect(await fileExists(path.join(run.appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'))).toBe(true);
      // npm saves the default range, `latest`, as the version it resolved.
      expect((await savedDependencies(run.appDir)).ioredis).toBe('^1.0.0');
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'installs file: targets inside the local app as declared: an absolute path, and a path through a symbolic link',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'local-inside-'));
      const appName = 'local-inside-app';
      const pkg = path.join(root, 'pkg');
      await writeJson(path.join(pkg, 'stubs/sdk/package.json'), { name: '@frontmcp/sdk', version: '0.0.0' });
      await writeJson(path.join(pkg, 'stubs/reflect-metadata-real/package.json'), {
        name: 'reflect-metadata',
        version: '0.0.0',
      });
      await symlink('reflect-metadata-real', path.join(pkg, 'stubs', 'reflect-metadata'));
      await writeApp(pkg, appName, {
        '@frontmcp/sdk': `file:${path.join(pkg, 'stubs', 'sdk')}`,
        'reflect-metadata': 'file:./stubs/reflect-metadata',
      });

      // The app installs its stubs from its own folders, which needs confirming.
      const run = await install(root, appName, pkg, ['--yes']);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).not.toContain('is not a registry version range or tag');
      for (const name of ['@frontmcp/sdk', 'reflect-metadata']) {
        const installed = JSON.parse(await readFile(path.join(run.appDir, 'node_modules', name, 'package.json')));
        expect(installed.version).toBe('0.0.0');
      }
    },
    TIMEOUT,
  );

  it(
    'installs a runtime package declared as a file: directory with the default range, from npm',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'npm-'));
      const appName = 'npm-ranges-app';
      const appSource = path.join(requireScratch(), 'published', appName);
      await writeScriptedRuntimePackage(path.join(appSource, 'runtime', 'ioredis'));
      await writeApp(appSource, appName, {
        '@frontmcp/sdk': '0.0.1',
        'reflect-metadata': '0.0.1',
        ioredis: 'file:./runtime/ioredis',
      });
      const tarballPath = pack(appSource);
      published.set(appName, {
        name: appName,
        version: '1.0.0',
        tarballName: path.basename(tarballPath),
        tarball: await readFileBuffer(tarballPath),
      });

      const run = await install(root, appName, appName);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(run.marker)).toBe(false);
      expect(run.result.stderr).toContain('for ioredis is not a registry version range or tag');
      const saved = await savedDependencies(run.appDir);
      expect(saved).toEqual({ '@frontmcp/sdk': '^0.0.1', 'reflect-metadata': '^0.0.1', ioredis: '^1.0.0' });
    },
    TIMEOUT,
  );
});
