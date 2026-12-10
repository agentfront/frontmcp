/**
 * E2E: `frontmcp install <path>` checks the manifest's native addons and installs the ones outside FrontMCP's own
 * list only once confirmed. The addon comes from a registry on 127.0.0.1 and writes a file from its postinstall.
 */
import { execFileSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { bytesToHex, fileExists, mkdir, mkdtemp, readFile, readFileBuffer, rm, sha1, writeFile } from '@frontmcp/utils';

import { runFrontmcpCliAsync, type CliResult } from './helpers/exec-cli';

const ADDON = 'scripted-addon';
const ADDON_SCRIPTS = { postinstall: `node -e "require('fs').writeFileSync(process.env.ADDON_MARKER, 'ran')"` };
/** An addon npm never installs here: it is restricted to an OS that does not exist. */
const OTHER_OS_ADDON = 'other-os-addon';
/**
 * With SLOW_STARTED set, writes that file, then waits until `<file>.release` exists (60 s at most): npm is still
 * running while it waits.
 */
const SLOW_SCRIPTS = {
  postinstall:
    `node -e "const fs = require('fs'); const s = process.env.SLOW_STARTED; if (s) { fs.writeFileSync(s, ''); ` +
    `const t0 = Date.now(); const t = setInterval(() => { ` +
    `if (fs.existsSync(s + '.release') || Date.now() - t0 > 60000) clearInterval(t); }, 50); }"`,
};
const TIMEOUT = 120_000;

let scratch: string | undefined;
let server: Server | undefined;
let registryUrl: string;

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** Packs `name` with `fields` and returns the tarball's file name and bytes. */
async function packAddon(scratchDir: string, name: string, fields: Record<string, unknown>): Promise<[string, Buffer]> {
  const addonDir = path.join(scratchDir, `${name}-src`);
  await writeJson(path.join(addonDir, 'package.json'), { name, version: '1.0.0', ...fields });
  // Node refuses to spawn a .cmd without a shell; the relative destination keeps spaces out of the command line.
  const tarballName = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--silent', '--pack-destination', '..'],
    { cwd: addonDir, shell: process.platform === 'win32' },
  )
    .toString()
    .trim();
  return [tarballName, await readFileBuffer(path.join(scratchDir, tarballName))];
}

async function startRegistry(scratchDir: string): Promise<void> {
  const addons: Record<string, Record<string, unknown>> = {
    [ADDON]: { scripts: ADDON_SCRIPTS },
    [OTHER_OS_ADDON]: { os: ['no-such-os'] },
  };
  const tarballs = new Map<string, Buffer>();
  const packuments = new Map<string, () => string>();
  for (const [name, fields] of Object.entries(addons)) {
    const [tarballName, tarball] = await packAddon(scratchDir, name, fields);
    const tarballPath = `${name}/-/${tarballName}`;
    tarballs.set(`/${tarballPath}`, tarball);
    // npm accepts a packument without `integrity` and checks the tarball against `shasum`.
    const shasum = bytesToHex(sha1(tarball));
    packuments.set(`/${name}`, () =>
      JSON.stringify({
        name,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': { name, version: '1.0.0', ...fields, dist: { tarball: `${registryUrl}${tarballPath}`, shasum } },
        },
      }),
    );
  }

  const registry = createServer((req, res) => {
    const packument = packuments.get(req.url ?? '');
    const tarball = tarballs.get(req.url ?? '');
    if (packument !== undefined) {
      res.setHeader('content-type', 'application/json');
      res.end(packument());
    } else if (tarball !== undefined) {
      res.end(tarball);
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

interface InstallRun {
  result: CliResult;
  root: string;
  appDir: string;
  marker: string;
}

/** Where the project lists the `ioredis` runtime package, a file: stub whose postinstall writes the marker too. */
type RuntimeStub = 'dependencies' | 'optionalDependencies';

interface FixtureOptions {
  /** Reinstall into the HOME of an earlier run. */
  existingRoot?: string;
  ioredisIn?: RuntimeStub;
  /** Dependencies of the `ioredis` stub, installed from the local registry with it. */
  ioredisDependencies?: Record<string, string>;
  /** Optional dependencies of the `ioredis` stub, from the local registry. */
  ioredisOptionalDependencies?: Record<string, string>;
  /** The `ioredis` stub's scripts; by default its postinstall writes the marker. */
  ioredisScripts?: Record<string, string>;
  /** More environment for the CLI and the npm it runs. */
  env?: Record<string, string>;
  /** Gets the CLI process once it starts. */
  onSpawn?: (cli: ChildProcess) => void;
}

/** A package with a prebuilt manifest, its runtime packages vendored as file: stubs, installed into its own HOME. */
async function installFixture(
  appName: string,
  nativeAddons: string[],
  flags: string[],
  {
    existingRoot,
    ioredisIn,
    ioredisDependencies,
    ioredisOptionalDependencies,
    ioredisScripts = ADDON_SCRIPTS,
    env,
    onSpawn,
  }: FixtureOptions = {},
): Promise<InstallRun> {
  const root = existingRoot ?? (await mkdtemp(path.join(requireScratch(), `${appName}-`)));
  const pkg = path.join(root, 'pkg');
  await writeJson(path.join(pkg, 'stubs/sdk/package.json'), { name: '@frontmcp/sdk', version: '0.0.0' });
  await writeJson(path.join(pkg, 'stubs/reflect-metadata/package.json'), {
    name: 'reflect-metadata',
    version: '0.0.0',
  });
  const dependencies: Record<string, string> = {
    '@frontmcp/sdk': 'file:./stubs/sdk',
    'reflect-metadata': 'file:./stubs/reflect-metadata',
  };
  const optionalDependencies: Record<string, string> = {};
  if (ioredisIn) {
    await writeJson(path.join(pkg, 'stubs/ioredis/package.json'), {
      name: 'ioredis',
      version: '0.0.0',
      scripts: ioredisScripts,
      dependencies: ioredisDependencies,
      optionalDependencies: ioredisOptionalDependencies,
    });
    (ioredisIn === 'dependencies' ? dependencies : optionalDependencies).ioredis = 'file:./stubs/ioredis';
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
  const result = await runFrontmcpCliAsync(
    ['install', pkg, ...flags],
    root,
    TIMEOUT,
    {
      HOME: root,
      USERPROFILE: root,
      ADDON_MARKER: marker,
      npm_config_registry: registryUrl,
      npm_config_cache: path.join(root, 'npm-cache'),
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      ...env,
    },
    onSpawn,
  );
  return { result, root, appDir: path.join(root, '.frontmcp', 'apps', appName), marker };
}

function requireScratch(): string {
  if (!scratch) throw new Error('the scratch directory was not created');
  return scratch;
}

describe('frontmcp install: native addons from the manifest', () => {
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-install-addons-'));
    await startRegistry(scratch);
  }, TIMEOUT);

  afterAll(async () => {
    const registry = server;
    try {
      if (registry) await new Promise<void>((resolve) => registry.close(() => resolve()));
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
      const run = await installFixture('declined-runtime-app', ['ioredis'], [], {
        ioredisIn: 'optionalDependencies',
      });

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
      const run = await installFixture('needed-runtime-app', ['ioredis'], [], {
        ioredisIn: 'dependencies',
      });

      expect(run.result.exitCode).not.toBe(0);
      expect(run.result.stdout + run.result.stderr).toContain('The app needs ioredis at runtime');
      expect(await fileExists(run.appDir)).toBe(false);
      expect(await fileExists(run.marker)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'without a terminal and without --yes, skips the addon and prints the npm install command that adds it',
    async () => {
      const run = await installFixture('skipped-app', [`${ADDON}@1.0.0`], []);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).toContain(`the app lists native addons ${ADDON}@1.0.0`);
      expect(run.result.stderr).toContain('pass --yes to install them');
      expect(run.result.stdout).toContain(`skipped native addons ${ADDON}@1.0.0; to add them: cd "${run.appDir}"`);
      expect(run.result.stdout).toContain(`npm install -- "${ADDON}@1.0.0"`);
      expect(await fileExists(run.marker)).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', ADDON))).toBe(false);
      expect(await fileExists(path.join(run.appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'takes --confirm-addons with a notice that it has no effect, and skips the addon as without it',
    async () => {
      const run = await installFixture('confirm-flag-app', [ADDON], ['--confirm-addons']);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).toContain('--confirm-addons has no effect');
      expect(run.result.stdout).toContain(`skipped native addons ${ADDON};`);
      expect(await fileExists(run.marker)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'without a terminal and with --yes, installs the addon without a notice',
    async () => {
      const run = await installFixture('confirmed-app', [ADDON], ['--yes']);

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stderr).not.toContain('native addons');
      expect(run.result.stdout).not.toContain('skipped native addons');
      expect(await fileExists(run.marker)).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', ADDON, 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'on a reinstall, removes an addon saved by an earlier install once it is declined',
    async () => {
      const first = await installFixture('reinstalled-app', [ADDON], ['--yes']);
      expect(first.result.exitCode).toBe(0);
      expect(await fileExists(path.join(first.appDir, 'node_modules', ADDON, 'package.json'))).toBe(true);
      await rm(first.marker, { force: true });
      // Without node_modules, npm builds the tree from package.json alone.
      await rm(path.join(first.appDir, 'node_modules'), { recursive: true, force: true });

      const again = await installFixture('reinstalled-app', [ADDON], [], {
        existingRoot: first.root,
      });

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

  it(
    'reports a declined addon that npm installs as a dependency of another package, and leaves it installed',
    async () => {
      const run = await installFixture('dependency-addon-app', [`${ADDON}@1.0.0`], [], {
        ioredisIn: 'dependencies',
        ioredisDependencies: { [ADDON]: '1.0.0' },
      });

      expect(run.result.exitCode).toBe(0);
      expect(run.result.stdout).toContain(
        `native addon ${ADDON} was not confirmed, and was installed as a dependency of ioredis; it stays installed`,
      );
      expect(run.result.stdout).not.toContain('skipped native addons');
      expect(await fileExists(path.join(run.appDir, 'node_modules', ADDON, 'package.json'))).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', 'ioredis', 'package.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'reports a declined addon as skipped when npm skips it, even though the lockfile lists it',
    async () => {
      const run = await installFixture('other-os-addon-app', [`${OTHER_OS_ADDON}@1.0.0`], [], {
        ioredisIn: 'dependencies',
        ioredisOptionalDependencies: { [OTHER_OS_ADDON]: '1.0.0' },
      });

      expect(run.result.exitCode).toBe(0);
      const lock = JSON.parse(await readFile(path.join(run.appDir, 'package-lock.json'))) as {
        packages: Record<string, unknown>;
      };
      expect(Object.keys(lock.packages).some((key) => key.endsWith(`node_modules/${OTHER_OS_ADDON}`))).toBe(true);
      expect(await fileExists(path.join(run.appDir, 'node_modules', OTHER_OS_ADDON))).toBe(false);
      expect(run.result.stdout).toContain(`skipped native addons ${OTHER_OS_ADDON}@1.0.0;`);
      expect(run.result.stdout).not.toContain('was installed as a dependency');
    },
    TIMEOUT,
  );

  // Windows has no SIGTERM to catch: process.kill() ends the process there.
  (process.platform === 'win32' ? it.skip : it)(
    'on SIGTERM during a reinstall, stops npm before putting package.json back, and npm writes nothing after',
    async () => {
      const first = await installFixture('signalled-reinstall-app', [ADDON], ['--yes'], {
        ioredisIn: 'dependencies',
        ioredisScripts: SLOW_SCRIPTS,
      });
      expect(first.result.exitCode).toBe(0);
      const file = path.join(first.appDir, 'package.json');
      const saved = await readFile(file);
      expect((JSON.parse(saved) as { dependencies?: Record<string, string> }).dependencies?.[ADDON]).toBeDefined();
      // Without node_modules, npm runs the stub's postinstall again.
      await rm(path.join(first.appDir, 'node_modules'), { recursive: true, force: true });

      const started = path.join(first.root, 'slow-postinstall-started');
      let cli: ChildProcess | undefined;
      const watcher = setInterval(() => {
        void fileExists(started).then((exists) => {
          if (exists && cli && cli.exitCode === null && !cli.killed) cli.kill('SIGTERM');
        });
      }, 50);
      let again: InstallRun;
      try {
        // The addon is declined this time, so the CLI edits package.json while npm runs.
        again = await installFixture('signalled-reinstall-app', [ADDON], [], {
          existingRoot: first.root,
          ioredisIn: 'dependencies',
          ioredisScripts: SLOW_SCRIPTS,
          env: { SLOW_STARTED: started },
          onSpawn: (child) => {
            cli = child;
            // Once the CLI has exited, let a postinstall npm did not stop finish: an npm still running would then
            // save package.json.
            child.once('exit', () => void writeFile(`${started}.release`, ''));
          },
        });
      } finally {
        clearInterval(watcher);
        await writeFile(`${started}.release`, '');
      }

      expect(await fileExists(started)).toBe(true);
      expect(again.result.exitCode).not.toBe(0);
      expect(await readFile(file)).toBe(saved);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(await readFile(file)).toBe(saved);
    },
    TIMEOUT,
  );

  it(
    'on a reinstall whose npm install fails, keeps the saved package.json as it was',
    async () => {
      const first = await installFixture('failed-reinstall-app', [ADDON], ['--yes']);
      expect(first.result.exitCode).toBe(0);
      const file = path.join(first.appDir, 'package.json');
      const saved = await readFile(file);
      expect((JSON.parse(saved) as { dependencies?: Record<string, string> }).dependencies?.[ADDON]).toBeDefined();

      // better-sqlite3 installs without confirming, and the local registry does not have it: npm install fails.
      const again = await installFixture('failed-reinstall-app', ['better-sqlite3', ADDON], [], {
        existingRoot: first.root,
      });

      expect(again.result.exitCode).not.toBe(0);
      expect(await readFile(file)).toBe(saved);
    },
    TIMEOUT,
  );
});
