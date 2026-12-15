/**
 * E2E: `frontmcp install` builds a package that has no prebuilt manifest, and installs the runtime packages a local
 * app keeps in its own folders. Without a terminal it does so with a notice, and with `--confirm-addons` only once
 * `--yes` confirms them. Both run the package's install scripts, which write a file here.
 * Packages come from a registry on 127.0.0.1; its `frontmcp` stub writes the manifest that `frontmcp build` would.
 */
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

import { fileExists, mkdir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { runFrontmcpCliAsync, type CliResult } from './helpers/exec-cli';
import { startLocalRegistry, type LocalRegistry } from './helpers/local-registry';

const WRITE_MARKER = `node -e "require('fs').writeFileSync(process.env.PACKAGE_MARKER, 'ran')"`;
const MARKER_SCRIPTS = { postinstall: WRITE_MARKER, prepare: WRITE_MARKER };
/** Writes `dist/<name>.manifest.json` and `dist/app.js` for the package.json in the current directory. */
const BUILD_STUB = `#!/usr/bin/env node
const fs = require('fs');
const { name } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/app.js', 'module.exports = {};\\n');
fs.writeFileSync('dist/' + name + '.manifest.json', JSON.stringify({
  name, version: '1.0.0', nodeVersion: '>=22', bundle: 'app.js',
  storage: { type: 'none', required: false }, dependencies: { system: [], nativeAddons: [] },
}));
`;
const REGISTRY_RUNTIME = { '@frontmcp/sdk': '0.0.1', 'reflect-metadata': '0.0.1' };
const TIMEOUT = 120_000;

let scratch: string | undefined;
let registry: LocalRegistry | undefined;

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** A package with a frontmcp.config and no manifest, whose own postinstall writes the marker. */
async function writeUnbuiltApp(dir: string, appName: string): Promise<void> {
  await writeJson(path.join(dir, 'package.json'), {
    name: appName,
    version: '1.0.0',
    scripts: MARKER_SCRIPTS,
    dependencies: { frontmcp: '0.0.1', ...REGISTRY_RUNTIME },
  });
  await writeJson(path.join(dir, 'frontmcp.config.json'), {});
}

/** A package with a prebuilt manifest that installs `ioredis` from its own folder; its postinstall writes the marker. */
async function writeAppWithLocalPackage(dir: string, appName: string): Promise<void> {
  await writeJson(path.join(dir, 'stubs', 'ioredis', 'package.json'), {
    name: 'ioredis',
    version: '0.0.0',
    scripts: MARKER_SCRIPTS,
  });
  await writeJson(path.join(dir, 'package.json'), {
    name: appName,
    version: '1.0.0',
    dependencies: REGISTRY_RUNTIME,
    optionalDependencies: { ioredis: 'file:./stubs/ioredis' },
  });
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

/**
 * Commits `<root>/pkg` to a bare repository that git reads for `https://github.com/<slug>`, offline, and returns the
 * environment that points git there. With `tag`, tags that commit and commits the app renamed `<name>-head` on top.
 */
async function publishToLocalGitHub(root: string, slug: string, tag?: string): Promise<Record<string, string>> {
  const work = path.join(root, 'pkg');
  const git = (args: string[], cwd: string): void => {
    execFileSync('git', args, { cwd, stdio: 'pipe' });
  };
  git(['init', '-q'], work);
  git(['add', '.'], work);
  git(['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'commit', '-q', '-m', 'app'], work);
  if (tag) {
    git(['-c', 'tag.gpgSign=false', 'tag', tag], work);
    await writeUnbuiltApp(work, `${path.basename(slug)}-head`);
    git(['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'commit', '-q', '-a', '-m', 'rename'], work);
  }
  git(['clone', '-q', '--bare', work, path.join(root, 'github', `${slug}.git`)], root);
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${path.join(root, 'github')}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  };
}

/** Installs `source` (by default the package in `<root>/pkg`) into the HOME `root`, without a terminal. */
async function install(
  root: string,
  appName: string,
  flags: string[],
  source = path.join(root, 'pkg'),
  env: Record<string, string> = {},
): Promise<InstallRun> {
  const marker = path.join(root, 'postinstall-ran');
  const result = await runFrontmcpCliAsync(['install', source, ...flags], root, TIMEOUT, {
    ...env,
    HOME: root,
    USERPROFILE: root,
    PACKAGE_MARKER: marker,
    npm_config_registry: requireRegistry().url,
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  });
  return { result, appDir: path.join(root, '.frontmcp', 'apps', appName), marker };
}

function requireScratch(): string {
  if (!scratch) throw new Error('the scratch directory was not created');
  return scratch;
}

function requireRegistry(): LocalRegistry {
  if (!registry) throw new Error('the registry was not started');
  return registry;
}

describe('frontmcp install: code that comes with the package', () => {
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-install-package-code-'));
    registry = await startLocalRegistry(scratch);
    await registry.publish('frontmcp', '0.0.1', { bin: { frontmcp: 'bin.js' } }, { 'bin.js': BUILD_STUB });
    await registry.publish('@frontmcp/sdk', '0.0.1');
    await registry.publish('reflect-metadata', '0.0.1');
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await registry?.close();
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  });

  it(
    'without a terminal, builds a package with no prebuilt manifest with a notice that names --confirm-addons',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'unbuilt-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'unbuilt-app');

      const run = await install(root, 'unbuilt-app', []);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).toContain('has no prebuilt manifest. Building it runs npm install and frontmcp build');
      expect(run.result.stderr).toContain('with --confirm-addons, the default in the next major version');
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'app.js'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'without a terminal and with --confirm-addons, refuses to build a package with no prebuilt manifest, and runs nothing',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'unbuilt-confirm-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'unbuilt-confirm-app');

      const run = await install(root, 'unbuilt-confirm-app', ['--confirm-addons']);

      expect(run.result.exitCode).not.toBe(0);
      const output = run.result.stdout + run.result.stderr;
      expect(output).toContain('has no prebuilt manifest. Building it runs npm install and frontmcp build');
      expect(output).toContain('To build it, pass --yes, or run frontmcp build --target node in the package first');
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(run.appDir)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'with --yes, builds a package with no prebuilt manifest and installs it',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'unbuilt-yes-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'built-app');

      const run = await install(root, 'built-app', ['--yes', '--confirm-addons']);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'app.js'))).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'clones an owner/repo source with git, and with --confirm-addons refuses to build it before any of its scripts run',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'github-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'github-app');
      const env = await publishToLocalGitHub(root, 'acme/github-app');

      const run = await install(root, 'github-app', ['--confirm-addons'], 'acme/github-app', env);

      expect(run.result.exitCode).not.toBe(0);
      const output = run.result.stdout + run.result.stderr;
      expect(output).toContain('source: git → github:acme/github-app');
      expect(output).toContain('github:acme/github-app has no prebuilt manifest.');
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(run.appDir)).toBe(false);
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'with --yes, clones and builds an owner/repo source',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'github-yes-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'github-yes-app');
      const env = await publishToLocalGitHub(root, 'acme/github-yes-app');

      const run = await install(root, 'github-yes-app', ['--yes'], 'acme/github-yes-app', env);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'app.js'))).toBe(true);
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'with --yes, clones a git source at the tag after #, not at the default branch',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'github-tag-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'tagged-app');
      const env = await publishToLocalGitHub(root, 'acme/tagged-app', 'v1');

      const run = await install(root, 'tagged-app', ['--yes'], 'github:acme/tagged-app#v1', env);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(path.join(run.appDir, 'app.js'))).toBe(true);
      expect(await fileExists(path.join(root, '.frontmcp', 'apps', 'tagged-app-head'))).toBe(false);
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'with --yes, clones a GitHub /tree/<tag> URL at that tag, with a slash in the tag given encoded',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'github-tree-'));
      await writeUnbuiltApp(path.join(root, 'pkg'), 'tree-app');
      const env = await publishToLocalGitHub(root, 'acme/tree-app', 'release/v1');

      const run = await install(root, 'tree-app', ['--yes'], 'https://github.com/acme/tree-app/tree/release%2Fv1', env);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(path.join(run.appDir, 'app.js'))).toBe(true);
      expect(await fileExists(path.join(root, '.frontmcp', 'apps', 'tree-app-head'))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'without a terminal, installs runtime packages from the local app folder with a notice',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'local-'));
      await writeAppWithLocalPackage(path.join(root, 'pkg'), 'local-package-app');

      const run = await install(root, 'local-package-app', []);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).toContain(
        'local-package-app installs ioredis from a local folder, which runs its install scripts. Pass --yes to confirm',
      );
      expect(await fileExists(run.marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'without a terminal and with --confirm-addons, refuses runtime packages from the local app folder, and runs nothing',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'local-confirm-'));
      await writeAppWithLocalPackage(path.join(root, 'pkg'), 'local-package-confirm-app');

      const run = await install(root, 'local-package-confirm-app', ['--confirm-addons']);

      expect(run.result.exitCode).not.toBe(0);
      expect(run.result.stdout + run.result.stderr).toContain(
        'local-package-confirm-app installs ioredis from a local folder, which runs its install scripts. Nothing was ' +
          'installed. To install it, pass --yes.',
      );
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(run.appDir)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'with --yes, installs runtime packages from the local app folder',
    async () => {
      const root = await mkdtemp(path.join(requireScratch(), 'local-yes-'));
      await writeAppWithLocalPackage(path.join(root, 'pkg'), 'local-package-yes-app');

      const run = await install(root, 'local-package-yes-app', ['--yes', '--confirm-addons']);

      expect(run.result.exitCode).toBe(0);
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', 'ioredis', 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );
});
