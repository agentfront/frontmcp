/**
 * E2E: `frontmcp install <path>` checks the manifest's native addons and installs the ones outside FrontMCP's own
 * list only once confirmed. The addon comes from a registry on 127.0.0.1 and writes a file from its postinstall.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { fileExists, mkdir, mkdtemp, readFile, rm, writeFile } from '@frontmcp/utils';

import { runFrontmcpCliAsync, type CliResult } from './helpers/exec-cli';
import { startLocalRegistry, type LocalRegistry } from './helpers/local-registry';

const ADDON = 'scripted-addon';
const ADDON_SCRIPTS = { postinstall: `node -e "require('fs').writeFileSync(process.env.ADDON_MARKER, 'ran')"` };
const TIMEOUT = 120_000;

let scratch: string | undefined;
let registry: LocalRegistry | undefined;

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

interface InstallRun {
  result: CliResult;
  root: string;
  appDir: string;
  marker: string;
}

/** Where the project lists the `ioredis` runtime package, a registry stub whose postinstall writes the marker too. */
type RuntimeStub = 'dependencies' | 'optionalDependencies';

/** A package with a prebuilt manifest, its runtime packages stubs from the local registry, installed into its own HOME (`existingRoot` reinstalls). */
async function installFixture(
  appName: string,
  nativeAddons: string[],
  flags: string[],
  existingRoot?: string,
  ioredisIn?: RuntimeStub,
): Promise<InstallRun> {
  const root = existingRoot ?? (await mkdtemp(path.join(requireScratch(), `${appName}-`)));
  const pkg = path.join(root, 'pkg');
  const dependencies: Record<string, string> = { '@frontmcp/sdk': '0.0.1', 'reflect-metadata': '0.0.1' };
  const optionalDependencies: Record<string, string> = {};
  if (ioredisIn) {
    (ioredisIn === 'dependencies' ? dependencies : optionalDependencies).ioredis = '0.0.1';
  }
  await writeJson(path.join(pkg, 'package.json'), {
    name: appName,
    version: '1.0.0',
    dependencies,
    optionalDependencies,
  });
  await writeFile(path.join(pkg, 'app.js'), 'module.exports = {};\n');
  await writeJson(path.join(pkg, `${appName}.manifest.json`), {
    name: appName,
    version: '1.0.0',
    nodeVersion: '>=22',
    bundle: 'app.js',
    storage: { type: 'none', required: false },
    dependencies: { system: [], nativeAddons },
  });

  const marker = path.join(root, 'postinstall-ran');
  const result = await runFrontmcpCliAsync(['install', pkg, ...flags], root, TIMEOUT, {
    HOME: root,
    USERPROFILE: root,
    ADDON_MARKER: marker,
    npm_config_registry: requireRegistry().url,
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  });
  return { result, root, appDir: path.join(root, '.frontmcp', 'apps', appName), marker };
}

function requireScratch(): string {
  if (!scratch) throw new Error('the scratch directory was not created');
  return scratch;
}

function requireRegistry(): LocalRegistry {
  if (!registry) throw new Error('the registry was not started');
  return registry;
}

describe('frontmcp install: native addons from the manifest', () => {
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-install-addons-'));
    registry = await startLocalRegistry(scratch);
    await registry.publish(ADDON, '1.0.0', { scripts: ADDON_SCRIPTS });
    await registry.publish('@frontmcp/sdk', '0.0.1');
    await registry.publish('reflect-metadata', '0.0.1');
    await registry.publish('ioredis', '0.0.1', { scripts: ADDON_SCRIPTS });
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await registry?.close();
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  });

  it(
    'refuses a manifest whose addons are an npm option or a path, and installs nothing',
    async () => {
      const redirected = path.join(requireScratch(), 'redirected');
      const run = await installFixture('disallowed-app', [`--prefix=${redirected}`, 'file:./addon'], ['--yes']);

      expect(run.result.exitCode).not.toBe(0);
      const output = run.result.stdout + run.result.stderr;
      expect(output).toContain('dependencies.nativeAddons.0');
      expect(output).toContain('dependencies.nativeAddons.1');
      expect(await fileExists(run.appDir)).toBe(false);
      expect(await fileExists(redirected)).toBe(false);
      expect(await fileExists(run.marker)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'refuses a manifest whose addon tag starts with ".", and installs nothing',
    async () => {
      const run = await installFixture('dot-tag-app', [`${ADDON}@.`, `${ADDON}@..`, `${ADDON}@.x`], ['--yes']);

      expect(run.result.exitCode).not.toBe(0);
      const output = run.result.stdout + run.result.stderr;
      expect(output).toContain('dependencies.nativeAddons.0');
      expect(output).toContain('dependencies.nativeAddons.1');
      expect(output).toContain('dependencies.nativeAddons.2');
      expect(await fileExists(run.appDir)).toBe(false);
      expect(await fileExists(run.marker)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'leaves out a declined addon that the project lists as an optional runtime package',
    async () => {
      const run = await installFixture(
        'declined-runtime-app',
        ['ioredis'],
        ['--confirm-addons'],
        undefined,
        'optionalDependencies',
      );

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stdout).toContain('skipped native addons ioredis;');
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', 'ioredis'))).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'))).toBe(true);
      const saved = JSON.parse(await readFile(path.join(run.appDir, 'package.json'))) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      expect(saved.dependencies?.ioredis).toBeUndefined();
      expect(saved.optionalDependencies?.ioredis).toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    'stops before installing anything when a declined addon is a runtime package the app needs',
    async () => {
      const run = await installFixture(
        'needed-runtime-app',
        ['ioredis'],
        ['--confirm-addons'],
        undefined,
        'dependencies',
      );

      expect(run.result.exitCode).not.toBe(0);
      expect(run.result.stdout + run.result.stderr).toContain('The app needs ioredis at runtime');
      expect(await fileExists(run.appDir)).toBe(false);
      expect(await fileExists(run.marker)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'with --confirm-addons and no terminal, skips the addon and says how to add it',
    async () => {
      const run = await installFixture('skipped-app', [`${ADDON}@1.0.0`], ['--confirm-addons']);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stdout).toContain(`skipped native addons ${ADDON}@1.0.0`);
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', ADDON))).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'without a terminal, still installs the addon and warns that it runs its install scripts',
    async () => {
      const run = await installFixture('warned-app', [ADDON], []);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).toContain('--confirm-addons');
      expect(await fileExists(run.marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'with --yes, installs the addon without a warning',
    async () => {
      const run = await installFixture('confirmed-app', [ADDON], ['--yes', '--confirm-addons']);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).not.toContain('--confirm-addons');
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', ADDON, 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'on a reinstall, removes an addon saved by an earlier install once it is declined',
    async () => {
      const first = await installFixture('reinstalled-app', [ADDON], ['--yes', '--confirm-addons']);
      expect(first.result.exitCode).toBe(0);
      expect(await fileExists(path.join(first.appDir, 'node_modules', ADDON, 'package.json'))).toBe(true);
      await rm(first.marker, { force: true });
      // Without node_modules, npm builds the tree from package.json alone.
      await rm(path.join(first.appDir, 'node_modules'), { recursive: true, force: true });

      const again = await installFixture('reinstalled-app', [ADDON], ['--confirm-addons'], first.root);

      expect(again.result.exitCode).toBe(0);
      expect(again.result.stdout).toContain(`skipped native addons ${ADDON}`);
      expect(await fileExists(again.marker)).toBe(false);
      expect(await fileExists(path.join(again.appDir, 'node_modules', ADDON))).toBe(false);
      const saved = JSON.parse(await readFile(path.join(again.appDir, 'package.json'))) as {
        dependencies?: Record<string, string>;
      };
      expect(saved.dependencies?.[ADDON]).toBeUndefined();
      expect(saved.dependencies?.['@frontmcp/sdk']).toBeDefined();
    },
    TIMEOUT,
  );
});
