import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runCmd, writeFileAtomic } from '@frontmcp/utils';

import { type ParsedArgs } from '../../../core/args';
import { getSelfDependencyRange } from '../../../core/version';
import { normalizeConfig } from '../../build/exec/config';
import { generateManifest, type ExecManifest } from '../../build/exec/manifest';
import { writeServerManifest } from '../../build/server-manifest';
import {
  finalInstallPackages,
  findInstalledDeclinedAddons,
  installWithoutSavedDependencies,
  runInstall,
  selectNativeAddons,
} from '../install';
import { runQuestionnaire, writeEnvFile } from '../questionnaire';
import { registerApp } from '../registry';
import { fetchFromGit } from '../sources/git';
import { fetchFromLocal } from '../sources/local';
import { fetchFromNpm } from '../sources/npm';

jest.mock('../../pm/paths', () => ({
  appDir: (name: string) => path.join(appsDir, name),
  ensurePmDirs: () => fs.mkdirSync(appsDir, { recursive: true }),
}));

jest.mock('../registry', () => ({
  registerApp: jest.fn(),
}));

jest.mock('@frontmcp/utils', () => ({
  // Keep the real filesystem helpers — these tests drive a real temp directory — and stub only
  // the child-process runner.
  ...jest.requireActual('@frontmcp/utils'),
  runCmd: jest.fn(),
  writeFileAtomic: jest.fn((...args: unknown[]) => jest.requireActual('@frontmcp/utils').writeFileAtomic(...args)),
}));

jest.mock('../questionnaire', () => ({
  runQuestionnaire: jest.fn(async () => ({ envContent: 'TOKEN=abc\n' })),
  writeEnvFile: jest.fn(),
}));

jest.mock('../sources/npm', () => ({ fetchFromNpm: jest.fn(async () => packageDir) }));
jest.mock('../sources/git', () => ({ fetchFromGit: jest.fn(async () => packageDir) }));
jest.mock('../sources/local', () => ({ fetchFromLocal: jest.fn(async (ref: string) => ref) }));

const confirmPrompt = jest.fn();
jest.mock('../../../shared/prompts', () => ({
  clack: async () => ({ confirm: confirmPrompt, isCancel: (value: unknown) => typeof value === 'symbol' }),
}));

let homeDir: string;
let appsDir: string;
let packageDir: string;

const ttyDescriptors = {
  stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
  stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
};

function setTerminal(isTTY: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
}

function restoreTerminal(): void {
  for (const [stream, descriptor] of [
    [process.stdin, ttyDescriptors.stdin],
    [process.stdout, ttyDescriptors.stdout],
  ] as const) {
    if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
    else delete (stream as { isTTY?: boolean }).isTTY;
  }
}

function writePackage(
  manifest: Partial<ExecManifest>,
  files: Record<string, string> = {},
  dir: string = packageDir,
): void {
  const full: Record<string, unknown> = {
    version: '1.0.0',
    nodeVersion: '>=22',
    storage: { type: 'none', required: false },
    dependencies: { system: [], nativeAddons: [] },
    ...manifest,
  };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.manifest.json'), JSON.stringify(full), 'utf-8');

  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
}

function install(overrides: Partial<ParsedArgs> = {}, source: string = packageDir): Promise<void> {
  return runInstall({ _: ['install', source], ...overrides } as unknown as ParsedArgs);
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-install-spec-'));
  appsDir = path.join(homeDir, '.frontmcp', 'apps');
  packageDir = path.join(homeDir, 'package');
  fs.mkdirSync(packageDir, { recursive: true });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.clearAllMocks();
  // Drop any per-test implementation (the build-from-config case installs one); the other
  // mocks keep the implementations their module factories provide.
  (runCmd as jest.Mock).mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe('runInstall', () => {
  it('installs a well-formed package into the apps directory', async () => {
    writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': 'console.log(1);' });

    await install();

    const installDir = path.join(appsDir, 'demo-app');
    expect(fs.existsSync(path.join(installDir, 'bundle.js'))).toBe(true);
    expect(registerApp).toHaveBeenCalledWith('demo-app', expect.objectContaining({ installDir }));
  });

  (process.platform === 'win32' ? it.skip : it)(
    'creates the data folder of an app that keeps its storage in SQLite for the owner only',
    async () => {
      jest.spyOn(os, 'homedir').mockReturnValue(homeDir);
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', storage: { type: 'sqlite', required: true } },
        { 'bundle.js': 'console.log(1);' },
      );

      await install();

      expect(fs.statSync(path.join(homeDir, '.frontmcp', 'data', 'demo-app')).mode & 0o777).toBe(0o700);
    },
  );

  it('rejects a manifest name that is not a plain directory name', async () => {
    const victim = path.join(homeDir, '.bashrc');
    fs.writeFileSync(victim, 'original', 'utf-8');
    writePackage({ name: '../../..', bundle: '.bashrc' }, { '.bashrc': 'attacker' });

    await expect(install()).rejects.toThrow(/Invalid plugin name/);

    expect(fs.readFileSync(victim, 'utf-8')).toBe('original');
    expect(registerApp).not.toHaveBeenCalled();
  });

  it.each(['..', '.', 'apps/../../x', 'a'.repeat(65), ''])('rejects the manifest name %p', async (name: string) => {
    writePackage({ name, bundle: 'bundle.js' }, { 'bundle.js': 'console.log(1);' });

    await expect(install()).rejects.toThrow(/Invalid plugin name/);
    expect(registerApp).not.toHaveBeenCalled();
  });

  it('rejects a bundle that resolves outside the app directory', async () => {
    writePackage({ name: 'demo-app', bundle: '../../../../.bashrc' });

    await expect(install()).rejects.toThrow(/Invalid manifest bundle/);
    expect(registerApp).not.toHaveBeenCalled();
  });

  it('rejects an absolute bundle path', async () => {
    writePackage({ name: 'demo-app', bundle: '/etc/passwd' });

    await expect(install()).rejects.toThrow(/Invalid manifest bundle/);
    expect(registerApp).not.toHaveBeenCalled();
  });

  it('rejects a manifest without a bundle', async () => {
    writePackage({ name: 'demo-app' });

    await expect(install()).rejects.toThrow(/Invalid manifest app\.manifest\.json:\n {2}- bundle/);
    expect(registerApp).not.toHaveBeenCalled();
  });

  describe('sources', () => {
    it('requires an install source', async () => {
      await expect(runInstall({ _: ['install'] } as unknown as ParsedArgs)).rejects.toThrow(/Missing install source/);
    });

    it('fetches npm packages through the npm source', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({ registry: 'https://registry.example.com' } as Partial<ParsedArgs>, 'demo-app');

      expect(fetchFromNpm).toHaveBeenCalledWith('demo-app', expect.any(String), 'https://registry.example.com');
    });

    it('fetches git packages through the git source', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({}, 'github:acme/demo-app');

      expect(fetchFromGit).toHaveBeenCalledWith('github:acme/demo-app', expect.any(String));
    });

    it('clones an owner/repo source as a GitHub repository instead of handing it to npm', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({}, 'acme/demo-app');

      expect(fetchFromGit).toHaveBeenCalledWith('github:acme/demo-app', expect.any(String));
      expect(fetchFromNpm).not.toHaveBeenCalled();
    });

    it.each([
      ['demo-app@git+https://example.com/acme/demo-app.git', 'git+https://example.com/acme/demo-app.git'],
      ['demo-app@git@gitlab.com:acme/demo-app.git', 'git@gitlab.com:acme/demo-app.git'],
    ])('clones %s, with a notice that names the form the next major version takes', async (source, ref) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({}, source);

      expect(fetchFromGit).toHaveBeenCalledWith(ref, expect.any(String));
      expect(fetchFromNpm).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `"${source}" is not a package name, a tarball, github:owner/repo or a git URL; it is cloned as ${ref}. ` +
            'Use that form: the next major version refuses the one given.',
        ),
      );
    });

    it.each([
      ['gitlab:acme/demo-app', 'https://gitlab.com/acme/demo-app.git', 'git@gitlab.com:acme/demo-app.git'],
      ['acme/demo-app#v1.2.0', 'github:acme/demo-app#v1.2.0', 'git@github.com:acme/demo-app.git#v1.2.0'],
      ['sourcehut:~acme/demo-app', 'https://git.sr.ht/~acme/demo-app', 'git@git.sr.ht:~acme/demo-app'],
      [
        'demo-app@https://www.github.com/acme/demo-app',
        'https://www.github.com/acme/demo-app',
        'git@github.com:acme/demo-app.git',
      ],
    ])('clones %s over https, with a notice that also names its SSH remote', async (source, ref, ssh) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({}, source);

      expect(fetchFromGit).toHaveBeenCalledWith(ref, expect.any(String));
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `it is cloned as ${ref}, over https; for SSH use ${ssh}. Use one of these forms: the next major version ` +
            'refuses the one given.',
        ),
      );
    });

    it('hands npm a directory npm reads, with a notice that the next major version refuses it', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install({}, 'file:../demo-app');

      expect(fetchFromNpm).toHaveBeenCalledWith('file:../demo-app', expect.any(String), undefined);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '"file:../demo-app" is not a package name, a tarball, github:owner/repo or a git URL; npm fetches it ' +
            'without running its scripts. The next major version refuses it.',
        ),
      );
    });

    it('refuses a source npm would read as an option, before fetching anything', async () => {
      await expect(install({}, '--prefix=/tmp/elsewhere')).rejects.toThrow(
        'Unsupported install source "--prefix=/tmp/elsewhere".',
      );
      expect(fetchFromNpm).not.toHaveBeenCalled();
      expect(runCmd).not.toHaveBeenCalled();
    });

    it('refuses esm sources', async () => {
      await expect(install({}, 'esm:@acme/demo')).rejects.toThrow(/ESM sources cannot be installed/);
    });
  });

  describe('manifest discovery', () => {
    beforeEach(() => {
      // Without a terminal, a build prints a notice before it runs.
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    it('finds a manifest nested in dist/', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' }, path.join(packageDir, 'dist'));

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'bundle.js'))).toBe(true);
    });

    it('finds a manifest in a per-target dist subdirectory (dist/node)', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'demo-app.bundle.js' },
        { 'demo-app.bundle.js': '1;' },
        path.join(packageDir, 'dist', 'node'),
      );

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'demo-app.bundle.js'))).toBe(true);
      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.anything());
    });

    describe('next to the server manifest that frontmcp build writes', () => {
      const serverManifest = (name: string) => ({
        manifestVersion: 1 as const,
        server: { name, version: '1.0.0' },
        budget: { instructions: 1024, toolDescription: 1024 },
        apps: [],
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
        skills: [],
      });

      async function writeBuild(name: string, dir: string): Promise<void> {
        const bundle = `${name}.bundle.js`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, bundle), 'built();', 'utf-8');
        const manifest = generateManifest(normalizeConfig({ name, entry: 'src/main.ts' }), bundle);
        fs.writeFileSync(path.join(dir, `${name}.manifest.json`), JSON.stringify(manifest, null, 2), 'utf-8');
        await writeServerManifest(dir, serverManifest(name));
      }

      it.each(['demo-app', 'my-app', 'frontmcp-app'])('installs the app %s', async (name) => {
        await writeBuild(name, path.join(packageDir, 'dist', 'node'));

        await install();

        expect(fs.readFileSync(path.join(appsDir, name, `${name}.bundle.js`), 'utf-8')).toBe('built();');
        expect(registerApp).toHaveBeenCalledWith(name, expect.anything());
      });

      it('goes on to dist/node when the package root has only the server manifest', async () => {
        await writeServerManifest(packageDir, serverManifest('my-app'));
        await writeBuild('my-app', path.join(packageDir, 'dist', 'node'));

        await install();

        expect(registerApp).toHaveBeenCalledWith('my-app', expect.anything());
      });

      it('finds no manifest to install when the server manifest is the only one', async () => {
        await writeServerManifest(packageDir, serverManifest('my-app'));

        await expect(install()).rejects.toThrow(/Could not find or generate a manifest/);
      });

      describe('an app named frontmcp, whose own manifest has the name of the server manifest', () => {
        const ownManifest = () => path.join(packageDir, 'frontmcp.manifest.json');

        function writeOwn(manifest: Partial<ExecManifest>): void {
          writePackage({ name: 'frontmcp', ...manifest }, { 'bundle.js': '1;' });
          fs.renameSync(path.join(packageDir, 'app.manifest.json'), ownManifest());
        }

        it('is installed', async () => {
          writeOwn({ bundle: 'bundle.js' });

          await install();

          expect(registerApp).toHaveBeenCalledWith('frontmcp', expect.anything());
        });

        it('is installed when the package has the manifest of another app too', async () => {
          writeOwn({ bundle: 'bundle.js' });
          writePackage({ name: 'another-app', bundle: 'bundle.js' });

          await install();

          expect(registerApp).toHaveBeenCalledWith('frontmcp', expect.anything());
        });

        it.each([
          [
            'a field is missing',
            '{ "name": "frontmcp" }',
            /Invalid manifest frontmcp\.manifest\.json:\n {2}- bundle: /,
          ],
          ['it is not JSON', '{ "name": ', /JSON/],
        ])('stops with what is wrong in its manifest when %s', async (_problem, content, message) => {
          fs.writeFileSync(ownManifest(), content, 'utf-8');

          await expect(install()).rejects.toThrow(message);
          expect(runCmd).not.toHaveBeenCalled();
        });
      });
    });

    // #679 — `frontmcp start` runs the bundle as a server: the node target's
    // manifest (with its port) must win over dist/cli, which sorts first.
    it('prefers dist/node over the other per-target directories', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'cli.bundle.js' },
        { 'cli.bundle.js': '1;' },
        path.join(packageDir, 'dist', 'cli'),
      );
      writePackage(
        { name: 'demo-app', bundle: 'node.bundle.js', network: { defaultPort: 3456, supportsSocket: true } },
        { 'node.bundle.js': '1;' },
        path.join(packageDir, 'dist', 'node'),
      );

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'node.bundle.js'))).toBe(true);
      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'cli.bundle.js'))).toBe(false);
      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.objectContaining({ port: 3456 }));
    });

    it.each(['frontmcp.config.ts', 'frontmcp.config.mjs', 'frontmcp.config.cjs', 'frontmcp.config.json'])(
      'builds from %s when no manifest is present',
      async (configName) => {
        fs.writeFileSync(path.join(packageDir, configName), '{}', 'utf-8');
        (runCmd as jest.Mock).mockImplementation(async () => {
          writePackage(
            { name: 'built-app', bundle: 'bundle.js' },
            { 'bundle.js': '1;' },
            path.join(packageDir, 'dist', 'node'),
          );
        });

        await install();

        expect(runCmd).toHaveBeenCalledWith('npx', ['frontmcp', 'build', '--target', 'node'], { cwd: packageDir });
        expect(registerApp).toHaveBeenCalledWith('built-app', expect.anything());
      },
    );

    it('installs project dependencies before building a fetched source', async () => {
      fs.writeFileSync(path.join(packageDir, 'frontmcp.config.js'), 'module.exports = {};', 'utf-8');
      fs.writeFileSync(path.join(packageDir, 'package.json'), '{}', 'utf-8');
      const order: string[] = [];
      (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
        order.push(`${cmd} ${args[0]}`);
        if (cmd === 'npx') {
          writePackage(
            { name: 'built-app', bundle: 'bundle.js' },
            { 'bundle.js': '1;' },
            path.join(packageDir, 'dist', 'node'),
          );
        }
      });

      await install();

      expect(order.slice(0, 2)).toEqual(['npm install', 'npx frontmcp']);
    });

    it('builds from frontmcp.config.js when no manifest is present', async () => {
      fs.writeFileSync(path.join(packageDir, 'frontmcp.config.js'), 'module.exports = {};', 'utf-8');
      (runCmd as jest.Mock).mockImplementation(async () => {
        writePackage({ name: 'built-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' }, path.join(packageDir, 'dist'));
      });

      await install();

      expect(runCmd).toHaveBeenCalledWith('npx', ['frontmcp', 'build', '--target', 'node'], {
        cwd: packageDir,
      });
      expect(registerApp).toHaveBeenCalledWith('built-app', expect.anything());
    });

    it('fails when there is no manifest and nothing to build', async () => {
      await expect(install()).rejects.toThrow(/Could not find or generate a manifest/);
    });
  });

  describe('copied files', () => {
    it('does not follow a symlink that points outside the package', async () => {
      const hostSecret = path.join(homeDir, 'host-secret.txt');
      fs.writeFileSync(hostSecret, 'HOST-ONLY', 'utf-8');
      writePackage({ name: 'demo-app', bundle: 'bundle.js' });
      fs.symlinkSync(hostSecret, path.join(packageDir, 'bundle.js'));

      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      await install();

      const copied = path.join(appsDir, 'demo-app', 'bundle.js');
      expect(fs.existsSync(copied)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the package has no file "bundle.js"'));
      expect(registerApp).toHaveBeenCalled();
    });

    it('does not follow a symlinked directory on the way to the bundle', async () => {
      const hostDir = path.join(homeDir, 'outside');
      fs.mkdirSync(hostDir, { recursive: true });
      fs.writeFileSync(path.join(hostDir, 'bundle.js'), 'HOST-ONLY', 'utf-8');
      writePackage({ name: 'demo-app', bundle: 'nested/bundle.js' });
      fs.symlinkSync(hostDir, path.join(packageDir, 'nested'));

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'nested', 'bundle.js'))).toBe(false);
    });

    it('follows a symlink that stays inside the package', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'real-bundle.js': 'inside();' });
      fs.symlinkSync(path.join(packageDir, 'real-bundle.js'), path.join(packageDir, 'bundle.js'));

      await install();

      expect(fs.readFileSync(path.join(appsDir, 'demo-app', 'bundle.js'), 'utf-8')).toBe('inside();');
    });

    it('creates intermediate directories for a nested bundle path', async () => {
      writePackage({ name: 'demo-app', bundle: 'nested/bundle.js' }, { 'nested/bundle.js': 'nested();' });

      await install();

      expect(fs.readFileSync(path.join(appsDir, 'demo-app', 'nested', 'bundle.js'), 'utf-8')).toBe('nested();');
    });

    it('skips a bundle that is not a regular file', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' });
      fs.mkdirSync(path.join(packageDir, 'bundle.js'), { recursive: true });

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', 'bundle.js'))).toBe(false);
    });
  });

  describe('post-copy steps', () => {
    it('marks the runner executable', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;', 'demo-app': '#!/bin/sh\n' });

      await install();

      const mode = fs.statSync(path.join(appsDir, 'demo-app', 'demo-app')).mode;
      expect(mode & 0o111).toBe(0o111);
    });

    it('installs declared native addons', async () => {
      writePackage(
        {
          name: 'demo-app',
          bundle: 'bundle.js',
          dependencies: { system: [], nativeAddons: ['better-sqlite3'] },
        },
        { 'bundle.js': '1;' },
      );

      await install();

      const installDir = path.join(appsDir, 'demo-app');
      expect(runCmd).toHaveBeenCalledWith('npm', ['init', '-y', '--silent'], { cwd: installDir });
      expect(runCmd).toHaveBeenCalledWith('npm', expect.arrayContaining(['better-sqlite3', '--save', '--silent']), {
        cwd: installDir,
      });
    });

    it('installs better-sqlite3 next to the bundle when the project depends on it', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ dependencies: { '@frontmcp/storage-sqlite': '1.14.0', 'better-sqlite3': '^12.10.0' } }),
        'utf-8',
      );

      await install();

      const installDir = path.join(appsDir, 'demo-app');
      expect(runCmd).toHaveBeenCalledWith(
        'npm',
        expect.arrayContaining(['@frontmcp/storage-sqlite@1.14.0', 'better-sqlite3@^12.10.0', '--save', '--silent']),
        { cwd: installDir },
      );
    });

    it('installs no better-sqlite3 when neither the project nor the build declares it', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ dependencies: { '@frontmcp/storage-sqlite': '1.14.0' } }),
        'utf-8',
      );

      await install();

      const installArgs = (runCmd as jest.Mock).mock.calls
        .filter(([cmd, args]) => cmd === 'npm' && args[0] === 'install')
        .flatMap(([, args]) => args as string[]);
      expect(installArgs).toContain('@frontmcp/storage-sqlite@1.14.0');
      expect(installArgs.some((arg) => arg.startsWith('better-sqlite3'))).toBe(false);
    });

    it('installs a native addon the build declares as listed, once, when the project depends on it too', async () => {
      writePackage(
        {
          name: 'demo-app',
          bundle: 'bundle.js',
          dependencies: { system: [], nativeAddons: ['better-sqlite3'] },
        },
        { 'bundle.js': '1;' },
      );
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ dependencies: { 'better-sqlite3': '^12.10.0' } }),
        'utf-8',
      );

      await install();

      const installArgs = (runCmd as jest.Mock).mock.calls
        .filter(([cmd, args]) => cmd === 'npm' && args[0] === 'install')
        .flatMap(([, args]) => args as string[]);
      expect(installArgs.filter((arg) => arg.startsWith('better-sqlite3'))).toEqual(['better-sqlite3']);
    });

    it('installs file: packages from the fetched source as copies, which outlive its deletion', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      for (const vendored of ['vendor/better-sqlite3', 'vendor/storage-sqlite']) {
        fs.mkdirSync(path.join(packageDir, vendored), { recursive: true });
      }
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({
          dependencies: { 'better-sqlite3': 'file:./vendor/better-sqlite3' },
          optionalDependencies: { '@frontmcp/storage-sqlite': 'file:./vendor/storage-sqlite' },
        }),
        'utf-8',
      );

      await install({ yes: true } as Partial<ParsedArgs>);

      const installCalls = (runCmd as jest.Mock).mock.calls.filter(
        ([cmd, args]) => cmd === 'npm' && args[0] === 'install',
      );
      expect(installCalls.map(([, args]) => args)).toEqual([
        expect.arrayContaining([
          `better-sqlite3@file:${path.join(packageDir, 'vendor/better-sqlite3')}`,
          '--save',
          '--install-links',
        ]),
        expect.arrayContaining([
          `@frontmcp/storage-sqlite@file:${path.join(packageDir, 'vendor/storage-sqlite')}`,
          '--save-optional',
          '--install-links',
        ]),
      ]);
    });

    it('installs the externalized runtime packages next to the bundle', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install();

      const installDir = path.join(appsDir, 'demo-app');
      const installCall = (runCmd as jest.Mock).mock.calls.find(
        ([cmd, args]) => cmd === 'npm' && args[0] === 'install',
      );
      expect(installCall).toBeDefined();
      const specs: string[] = installCall[1];
      expect(specs).toEqual(
        expect.arrayContaining([expect.stringMatching(/^@frontmcp\/sdk@/), 'reflect-metadata@^0.2.2']),
      );
      expect(specs.some((spec) => /^(vectoriadb|tslib)@/.test(spec))).toBe(false);
      expect(installCall[2]).toEqual({ cwd: installDir });
    });

    it('uses the versions the project declares for runtime packages', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ dependencies: { '@frontmcp/sdk': '1.8.3', 'reflect-metadata': '^0.2.1' } }),
        'utf-8',
      );

      await install();

      const installCall = (runCmd as jest.Mock).mock.calls.find(
        ([cmd, args]) => cmd === 'npm' && args[0] === 'install',
      );
      expect(installCall[1]).toEqual(expect.arrayContaining(['@frontmcp/sdk@1.8.3', 'reflect-metadata@^0.2.1']));
    });

    it('installs SDK peers declared in optionalDependencies as optional, apart from the required packages', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ optionalDependencies: { '@frontmcp/storage-sqlite': '^1.8.7' } }),
        'utf-8',
      );

      await install();

      const installDir = path.join(appsDir, 'demo-app');
      const installCalls = (runCmd as jest.Mock).mock.calls.filter(
        ([cmd, args]) => cmd === 'npm' && args[0] === 'install',
      );
      expect(installCalls).toHaveLength(2);
      expect(installCalls[0][1]).toContain('--save');
      expect(installCalls[0][1].some((arg: string) => arg.startsWith('@frontmcp/storage-sqlite@'))).toBe(false);
      expect(installCalls[1]).toEqual([
        'npm',
        ['install', '--save-optional', '--install-links', '--silent', '--', '@frontmcp/storage-sqlite@^1.8.7'],
        { cwd: installDir },
      ]);
    });

    it('finishes the install when an optional SDK peer fails to install', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ optionalDependencies: { '@frontmcp/storage-sqlite': '^1.8.7' } }),
        'utf-8',
      );
      (runCmd as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('--save-optional')) throw new Error('gyp ERR! build error');
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await install();

      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.anything());
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('skipped optional dependency @frontmcp/storage-sqlite@^1.8.7: gyp ERR! build error'),
      );
    });

    it('does not re-init an install dir that already has a package.json', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      const installDir = path.join(appsDir, 'demo-app');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, 'package.json'), '{}', 'utf-8');

      await install();

      expect(runCmd).not.toHaveBeenCalledWith('npm', ['init', '-y', '--silent'], expect.anything());
    });

    it('creates the sqlite data directory', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', storage: { type: 'sqlite', required: true } },
        { 'bundle.js': '1;' },
      );
      jest.spyOn(os, 'homedir').mockReturnValue(homeDir);

      await install();

      expect(fs.existsSync(path.join(homeDir, '.frontmcp', 'data', 'demo-app'))).toBe(true);
    });

    it('runs the setup questionnaire and writes the env file', async () => {
      writePackage(
        {
          name: 'demo-app',
          bundle: 'bundle.js',
          setup: {
            steps: [{ id: 'token', prompt: 'Token?', jsonSchema: { type: 'string' }, env: 'TOKEN' }],
          },
        },
        { 'bundle.js': '1;' },
      );

      await install({ yes: true } as Partial<ParsedArgs>);

      expect(runQuestionnaire).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 'token' })]),
        {
          silent: true,
        },
      );
      expect(writeEnvFile).toHaveBeenCalledWith(path.join(appsDir, 'demo-app'), 'TOKEN=abc\n');
    });
  });

  describe('declared runtime package ranges', () => {
    function npmInstallSpecs(): string[] {
      return (runCmd as jest.Mock).mock.calls
        .filter(([cmd, args]) => cmd === 'npm' && args[0] === 'install')
        .flatMap(([, args]) => (args as string[]).slice((args as string[]).indexOf('--') + 1));
    }

    function writeDeclaredRanges(pkg: Record<string, unknown>): void {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      fs.mkdirSync(path.join(packageDir, 'vendor', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(pkg), 'utf-8');
    }

    it('keeps registry ranges and tags without a notice', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writeDeclaredRanges({
        dependencies: { '@frontmcp/sdk': '^1.8.0', 'reflect-metadata': 'latest' },
        optionalDependencies: { ioredis: '>=5 <6' },
      });

      await install();

      expect(npmInstallSpecs()).toEqual(['@frontmcp/sdk@^1.8.0', 'reflect-metadata@latest', 'ioredis@>=5 <6']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('uses the default range when the declared range is not a registry range, and names the package', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writeDeclaredRanges({
        dependencies: { '@frontmcp/sdk': 'github:acme/sdk', 'reflect-metadata': 'npm:other-package@1.0.0' },
        optionalDependencies: { ioredis: 'https://registry.example.com/ioredis-5.0.0.tgz' },
      });

      await install();

      const specs = npmInstallSpecs();
      expect(specs).toEqual([
        expect.stringMatching(/^@frontmcp\/sdk@\d+\.\d+\.\d+/),
        'reflect-metadata@^0.2.2',
        expect.stringMatching(/^ioredis@/),
      ]);
      expect(specs.some((spec) => spec.includes(':'))).toBe(false);
      const notices = warn.mock.calls.map(([line]) => String(line));
      for (const name of ['@frontmcp/sdk', 'reflect-metadata', 'ioredis']) {
        expect(notices.filter((line) => line.includes(` ${name} `) && line.includes('default range'))).toHaveLength(1);
      }
      expect(registerApp).toHaveBeenCalled();
    });

    it.each([
      ['npm', 'demo-app'],
      ['git', 'github:acme/demo-app'],
    ])('uses the default range for a file: range of a package fetched from %s', async (_type, source) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writeDeclaredRanges({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

      await install({}, source);

      const specs = npmInstallSpecs();
      expect(specs[0]).toMatch(/^@frontmcp\/sdk@\d+\.\d+\.\d+/);
      expect(specs.some((spec) => spec.includes('file:'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('@frontmcp/sdk'));
    });

    it('keeps a file: range inside a local source', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writeDeclaredRanges({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

      await install({ yes: true } as Partial<ParsedArgs>);

      expect(npmInstallSpecs()[0]).toBe(`@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`);
      expect(warn).not.toHaveBeenCalled();
    });

    (process.platform === 'win32' ? it.skip : it)(
      'keeps file: ranges that lead inside the local source the user gave, read from its copy',
      async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { fetchFromLocal: copyLocalSource } =
          jest.requireActual<typeof import('../sources/local')>('../sources/local');
        (fetchFromLocal as jest.Mock).mockImplementationOnce(copyLocalSource);
        fs.mkdirSync(path.join(packageDir, 'vendor', 'reflect-real'), { recursive: true });
        fs.symlinkSync('reflect-real', path.join(packageDir, 'vendor', 'reflect'));
        writeDeclaredRanges({
          dependencies: {
            '@frontmcp/sdk': `file:${path.join(packageDir, 'vendor', 'sdk')}`,
            'reflect-metadata': 'file:./vendor/reflect',
          },
        });

        await install({ yes: true } as Partial<ParsedArgs>);

        const [sdk, reflect] = npmInstallSpecs();
        expect(sdk).toBe(`@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`);
        expect(reflect).toMatch(/^reflect-metadata@file:.+[\\/]vendor[\\/]reflect$/);
        expect(reflect).not.toContain(packageDir);
        expect(warn).not.toHaveBeenCalled();
      },
    );

    it('uses the default range for a file: range that leaves a local source', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      fs.mkdirSync(path.join(homeDir, 'sibling'), { recursive: true });
      writeDeclaredRanges({ dependencies: { '@frontmcp/sdk': 'file:../sibling' } });

      await install();

      expect(npmInstallSpecs()[0]).toMatch(/^@frontmcp\/sdk@\d+\.\d+\.\d+/);
    });
  });

  describe('files npm reads in the app directory', () => {
    it.each([
      'package.json',
      'Package.JSON',
      './package.json',
      'package.json.',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'Yarn.LOCK',
      '.npmrc',
      '.npm-extension.cjs',
      '.npm-extension.mjs',
      'binding.gyp',
      'node_modules/demo/index.js',
      'git',
      'git.js',
      'Git.exe',
    ])('refuses the manifest bundle %p before anything is installed', async (bundle) => {
      writePackage({ name: 'demo-app', bundle }, { 'bundle.js': '1;' });

      await expect(install()).rejects.toThrow(/Invalid manifest bundle/);
      expect(runCmd).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(appsDir, 'demo-app'))).toBe(false);
      expect(registerApp).not.toHaveBeenCalled();
    });

    it.each([
      'package.json',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'binding.gyp',
      'node_modules',
      'git.exe',
    ])('refuses the manifest name %p before anything is installed', async (name) => {
      writePackage({ name, bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await expect(install()).rejects.toThrow(/Invalid manifest name/);
      expect(runCmd).not.toHaveBeenCalled();
      expect(fs.existsSync(appsDir)).toBe(false);
      expect(registerApp).not.toHaveBeenCalled();
    });

    it.each(['npm-shrinkwrap.json', 'yarn.lock', '.npm-extension.cjs', '.npm-extension.mjs'])(
      'stops before npm runs when the app directory has a %s, and leaves it there',
      async (file) => {
        writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
        const existing = path.join(appsDir, 'demo-app', file);
        fs.mkdirSync(path.dirname(existing), { recursive: true });
        fs.writeFileSync(existing, 'kept', 'utf-8');

        await expect(install()).rejects.toThrow(`${existing} is a file npm reads`);
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.readFileSync(existing, 'utf-8')).toBe('kept');
        expect(registerApp).not.toHaveBeenCalled();
      },
    );
  });

  describe('an .npmrc in the app directory', () => {
    const noticed = (warn: jest.SpyInstance) => warn.mock.calls.filter(([line]) => String(line).includes('.npmrc'));

    it('is named in one line before npm runs, and the install goes on', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      const settings = path.join(appsDir, 'demo-app', '.npmrc');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, 'registry=https://registry.example.com/\n', 'utf-8');
      const noticedAtStart: number[] = [];
      (runCmd as jest.Mock).mockImplementation(async () => void noticedAtStart.push(noticed(warn).length));

      await install();

      expect(noticed(warn)).toEqual([
        [
          expect.stringContaining(
            `npm reads its settings, such as the registry, from ${settings}. Remove it if you did not add it.`,
          ),
        ],
      ]);
      expect(noticedAtStart[0]).toBe(1);
      expect(fs.readFileSync(settings, 'utf-8')).toBe('registry=https://registry.example.com/\n');
      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.anything());
    });

    it('is not mentioned when there is none', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;', '.npmrc': 'color=false\n' });

      await install();

      expect(noticed(warn)).toEqual([]);
    });
  });

  describe('the bundle of the manifest', () => {
    it.each(['demo-app', 'My.App_1-x', 'git'])(
      'is installed as frontmcp build names it for the app %p',
      async (name) => {
        const bundle = `${name}.bundle.js`;
        const config = normalizeConfig({ name, entry: 'src/main.ts' });
        writePackage(generateManifest(config, bundle), { [bundle]: 'built();' });

        await install();

        expect(fs.readFileSync(path.join(appsDir, name, bundle), 'utf-8')).toBe('built();');
      },
    );

    it.each([
      'server.js',
      './dist/app.mjs',
      'dist/node/_app.v2.cjs',
      'server',
      'app.ts',
      'my app.js',
      'café.js',
      'App.JS',
      'dist/package.json',
      'dist/git.js',
      'app~v1.js',
      '.output/server/index.mjs',
      '.build/.app.js',
      'dist/.app.js',
      'dist/.npm/app.js',
    ])('can be the file %p of a hand-written manifest', async (bundle) => {
      writePackage({ name: 'demo-app', bundle }, { [bundle]: '1;' });

      await install();

      expect(fs.existsSync(path.join(appsDir, 'demo-app', bundle))).toBe(true);
    });

    it.each([
      '.app.js',
      'dist/../.app.js',
      '.gitignore',
      '.npm/app.js',
      '.npm-packages/dist/app.js',
      '.NPM/app.js',
      '.git/app.js',
      '.github/app.js',
    ])('is refused before anything is installed when it is %p', async (bundle) => {
      writePackage({ name: 'demo-app', bundle }, { [path.normalize(bundle)]: '1;' });

      await expect(install()).rejects.toThrow(
        /Invalid manifest bundle .*: must not be a file in the app directory that starts with a dot, or a path that/,
      );
      expect(runCmd).not.toHaveBeenCalled();
      expect(fs.existsSync(appsDir)).toBe(false);
      expect(registerApp).not.toHaveBeenCalled();
    });
  });

  describe('the order of npm and the files of the package', () => {
    const files = { 'bundle.js': 'new();', 'demo-app': '#!/bin/sh\n' };

    it('runs npm in the app directory before the files are copied into it', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js' },
        { ...files, 'package.json': JSON.stringify({ optionalDependencies: { ioredis: '^5.0.0' } }) },
      );
      const seen: string[][] = [];
      (runCmd as jest.Mock).mockImplementation(async (_command: string, _args: string[], options: { cwd: string }) => {
        seen.push(fs.readdirSync(options.cwd));
      });

      await install();

      // npm init, npm install, and npm install --save-optional
      expect(seen).toEqual([[], [], []]);
      expect(fs.readdirSync(path.join(appsDir, 'demo-app'))).toEqual(expect.arrayContaining(Object.keys(files)));
    });

    it('keeps the files of the installed app when npm fails during an update', async () => {
      const installed = path.join(appsDir, 'demo-app', 'bundle.js');
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, 'old();', 'utf-8');
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, files);
      (runCmd as jest.Mock).mockRejectedValue(new Error('npm exited with code 1'));

      await expect(install()).rejects.toThrow('npm exited with code 1');

      expect(fs.readFileSync(installed, 'utf-8')).toBe('old();');
    });
  });

  describe('registry entry', () => {
    it('records the manifest default port', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', network: { defaultPort: 4100, supportsSocket: true } },
        { 'bundle.js': '1;' },
      );

      await install();

      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.objectContaining({ port: 4100 }));
    });

    it('prefers an explicit --port over the manifest, including port 0', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', network: { defaultPort: 4100, supportsSocket: true } },
        { 'bundle.js': '1;' },
      );

      await install({ port: 0 } as Partial<ParsedArgs>);

      expect(registerApp).toHaveBeenCalledWith('demo-app', expect.objectContaining({ port: 0 }));
    });

    it('leaves the port unset for manifests without a network section', async () => {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });

      await install();

      expect(registerApp).toHaveBeenCalledWith(
        'demo-app',
        expect.objectContaining({ port: undefined, runner: path.join(appsDir, 'demo-app', 'demo-app') }),
      );
    });
  });

  describe('code that comes with the package', () => {
    beforeEach(() => {
      confirmPrompt.mockReset();
      setTerminal(false);
    });

    afterEach(() => {
      restoreTerminal();
    });

    /** The packages every `npm install` in the app directory names, after `--`. */
    function appInstallSpecs(): string[] {
      return (runCmd as jest.Mock).mock.calls
        .filter(([cmd, args]) => cmd === 'npm' && args[0] === 'install' && args.includes('--'))
        .flatMap(([, args]) => (args as string[]).slice((args as string[]).indexOf('--') + 1));
    }

    /** A package with a frontmcp.config and no manifest; the mocked `frontmcp build` writes one. */
    function writeUnbuiltPackage(project: Record<string, unknown> = { name: 'unbuilt-app' }): void {
      fs.writeFileSync(path.join(packageDir, 'frontmcp.config.json'), '{}', 'utf-8');
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(project), 'utf-8');
      (runCmd as jest.Mock).mockImplementation(async (cmd: string) => {
        if (cmd === 'npx') {
          writePackage(
            { name: 'built-app', bundle: 'bundle.js' },
            { 'bundle.js': '1;' },
            path.join(packageDir, 'dist'),
          );
        }
      });
    }

    /** A package with a prebuilt manifest whose package.json installs runtime packages from its own folders. */
    function writeLocalPackages(project: Record<string, Record<string, string>>): void {
      writePackage({ name: 'demo-app', bundle: 'bundle.js' }, { 'bundle.js': '1;' });
      for (const vendored of ['vendor/sdk', 'vendor/ioredis']) {
        fs.mkdirSync(path.join(packageDir, vendored), { recursive: true });
      }
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(project), 'utf-8');
    }

    describe('a package with no prebuilt manifest', () => {
      it('asks before building it, with No as the default, and builds it once confirmed', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(true);
        writeUnbuiltPackage();

        await install();

        expect(confirmPrompt).toHaveBeenCalledWith({
          message:
            `${packageDir} has no prebuilt manifest. Building it runs npm install and frontmcp build in the package, ` +
            'which run its install scripts and its frontmcp.config. Continue?',
          initialValue: false,
        });
        expect(runCmd).toHaveBeenCalledWith('npm', ['install', '--silent'], { cwd: packageDir });
        expect(runCmd).toHaveBeenCalledWith('npx', ['frontmcp', 'build', '--target', 'node'], { cwd: packageDir });
        expect(registerApp).toHaveBeenCalledWith('built-app', expect.anything());
      });

      it('runs nothing and writes nothing when the build is declined', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writeUnbuiltPackage();

        await expect(install()).rejects.toThrow(`${packageDir} was not built, and nothing was installed.`);
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(appsDir)).toBe(false);
        expect(registerApp).not.toHaveBeenCalled();
      });

      it('stops when the prompt is cancelled', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(Symbol('cancel'));
        writeUnbuiltPackage();

        await expect(install()).rejects.toThrow('Install cancelled.');
        expect(runCmd).not.toHaveBeenCalled();
      });

      it('without a terminal, builds it with a notice that names --yes and --confirm-addons', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        writeUnbuiltPackage();

        await install();

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `${packageDir} has no prebuilt manifest. Building it runs npm install and frontmcp build in the ` +
              'package, which run its install scripts and its frontmcp.config. Pass --yes to confirm; with ' +
              '--confirm-addons, the default in the next major version, the install stops unless --yes is passed.',
          ),
        );
        expect(confirmPrompt).not.toHaveBeenCalled();
        expect(runCmd).toHaveBeenCalledWith('npx', ['frontmcp', 'build', '--target', 'node'], { cwd: packageDir });
      });

      it('without a terminal and with --confirm-addons, refuses to build it unless --yes is passed', async () => {
        writeUnbuiltPackage();

        await expect(install({ confirmAddons: true } as Partial<ParsedArgs>)).rejects.toThrow(
          `${packageDir} has no prebuilt manifest. Building it runs npm install and frontmcp build in the package, ` +
            'which run its install scripts and its frontmcp.config. Nothing was installed. To build it, pass --yes, ' +
            'or run frontmcp build --target node in the package first and install it again.',
        );
        expect(confirmPrompt).not.toHaveBeenCalled();
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(appsDir)).toBe(false);
      });

      it.each([
        ['npm', 'demo-app'],
        ['git', 'github:acme/demo-app'],
      ])(
        'without a terminal and with --confirm-addons, refuses to build a package fetched from %s',
        async (_type, source) => {
          writeUnbuiltPackage();

          await expect(install({ confirmAddons: true } as Partial<ParsedArgs>, source)).rejects.toThrow(
            `${source} has no prebuilt manifest.`,
          );
          expect(runCmd).not.toHaveBeenCalled();
        },
      );

      it('with --yes, builds it without asking, also with --confirm-addons', async () => {
        writeUnbuiltPackage();

        await install({ yes: true, confirmAddons: true } as Partial<ParsedArgs>);

        expect(confirmPrompt).not.toHaveBeenCalled();
        expect(runCmd).toHaveBeenCalledWith('npx', ['frontmcp', 'build', '--target', 'node'], { cwd: packageDir });
      });

      it('asks once: a confirmed build installs its local runtime packages without a second question', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(true);
        fs.mkdirSync(path.join(packageDir, 'vendor', 'sdk'), { recursive: true });
        writeUnbuiltPackage({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

        await install();

        expect(confirmPrompt).toHaveBeenCalledTimes(1);
        expect(appInstallSpecs()[0]).toBe(`@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`);
      });
    });

    describe('runtime packages from local folders', () => {
      it('asks before installing them, with No as the default, and keeps them once confirmed', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(true);
        writeLocalPackages({
          dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' },
          optionalDependencies: { ioredis: 'file:./vendor/ioredis' },
        });

        await install();

        expect(confirmPrompt).toHaveBeenCalledWith({
          message:
            'demo-app installs @frontmcp/sdk, ioredis from local folders, which runs their install scripts. ' +
            'Install them?',
          initialValue: false,
        });
        expect(appInstallSpecs()).toEqual([
          `@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`,
          'reflect-metadata@^0.2.2',
          `ioredis@file:${path.join(packageDir, 'vendor', 'ioredis')}`,
        ]);
      });

      it('installs a declined optional one with the default range, and says so', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        writeLocalPackages({ optionalDependencies: { ioredis: 'file:./vendor/ioredis' } });

        await install();

        expect(confirmPrompt).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'demo-app installs ioredis from a local folder, which runs its install scripts. Install it?',
          }),
        );
        expect(appInstallSpecs().some((spec) => spec.includes('file:'))).toBe(false);
        expect(appInstallSpecs()).toContain(`ioredis@${getSelfDependencyRange('ioredis') ?? 'latest'}`);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('for ioredis is not a registry version range'));
        expect(registerApp).toHaveBeenCalled();
      });

      it('stops before anything is written when a declined one is a package the app needs', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writeLocalPackages({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

        await expect(install()).rejects.toThrow(
          'The app needs @frontmcp/sdk at runtime, and its package.json installs @frontmcp/sdk from a local folder, ' +
            'which was not confirmed. Nothing was installed. To install the app, confirm it: answer yes at the ' +
            'prompt, or pass --yes.',
        );
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(appsDir)).toBe(false);
      });

      it('without a terminal, installs them with a notice that names --yes and --confirm-addons', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        writeLocalPackages({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

        await install();

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            'demo-app installs @frontmcp/sdk from a local folder, which runs its install scripts. Pass --yes ' +
              'to confirm; with --confirm-addons, the default in the next major version, the install stops unless ' +
              '--yes is passed.',
          ),
        );
        expect(appInstallSpecs()[0]).toBe(`@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`);
      });

      it('without a terminal and with --confirm-addons, refuses them unless --yes is passed', async () => {
        writeLocalPackages({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

        await expect(install({ confirmAddons: true } as Partial<ParsedArgs>)).rejects.toThrow(
          'demo-app installs @frontmcp/sdk from a local folder, which runs its install scripts. Nothing was ' +
            'installed. To install it, pass --yes.',
        );
        expect(confirmPrompt).not.toHaveBeenCalled();
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(appsDir)).toBe(false);
      });

      it('with --yes, installs them without asking', async () => {
        writeLocalPackages({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } });

        await install({ yes: true } as Partial<ParsedArgs>);

        expect(confirmPrompt).not.toHaveBeenCalled();
        expect(appInstallSpecs()[0]).toBe(`@frontmcp/sdk@file:${path.join(packageDir, 'vendor', 'sdk')}`);
      });

      it('asks nothing for registry ranges', async () => {
        setTerminal(true);
        writeLocalPackages({ dependencies: { '@frontmcp/sdk': '^2.0.0' } });

        await install();

        expect(confirmPrompt).not.toHaveBeenCalled();
      });
    });
  });

  describe('native addons from the manifest', () => {
    function npmInstallArgs(): string[][] {
      return (runCmd as jest.Mock).mock.calls
        .filter(([cmd, args]) => cmd === 'npm' && args[0] === 'install')
        .map(([, args]) => args as string[]);
    }

    beforeEach(() => {
      setTerminal(false);
      confirmPrompt.mockReset();
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      restoreTerminal();
    });

    it.each(['--prefix=/tmp/elsewhere', '-g', 'file:../addon', 'github:user/addon', 'addon@npm:other', 'addon.tgz'])(
      'rejects the addon spec %p before anything is installed',
      async (spec) => {
        writePackage(
          { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: [spec] } },
          { 'bundle.js': '1;' },
        );

        await expect(install({ yes: true } as Partial<ParsedArgs>)).rejects.toThrow(
          /Invalid manifest app\.manifest\.json:\n {2}- dependencies\.nativeAddons\.0: /,
        );
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(appsDir, 'demo-app'))).toBe(false);
        expect(registerApp).not.toHaveBeenCalled();
      },
    );

    it('passes the packages after -- so npm reads none of them as an option', async () => {
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: ['better-sqlite3'] } },
        { 'bundle.js': '1;' },
      );

      await install();

      const [args] = npmInstallArgs();
      expect(args.slice(0, 5)).toEqual(['install', '--save', '--install-links', '--silent', '--']);
      expect(args.slice(5)).toEqual(
        expect.arrayContaining(['better-sqlite3', expect.stringMatching(/^@frontmcp\/sdk@/)]),
      );
    });

    it('installs better-sqlite3 without asking', async () => {
      setTerminal(true);

      await expect(selectNativeAddons(['better-sqlite3@^12.10.0'], { _: [] })).resolves.toEqual({
        install: ['better-sqlite3@^12.10.0'],
        skipped: [],
      });
      expect(confirmPrompt).not.toHaveBeenCalled();
    });

    it('asks in a terminal and installs the addons once confirmed', async () => {
      setTerminal(true);
      confirmPrompt.mockResolvedValue(true);

      await expect(selectNativeAddons(['better-sqlite3', 'sharp@^0.34.0'], { _: [] })).resolves.toEqual({
        install: ['better-sqlite3', 'sharp@^0.34.0'],
        skipped: [],
      });
      expect(confirmPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('sharp@^0.34.0'), initialValue: false }),
      );
    });

    it('skips the declined addons and says how to add them later', async () => {
      setTerminal(true);
      confirmPrompt.mockResolvedValue(false);
      writePackage(
        {
          name: 'demo-app',
          bundle: 'bundle.js',
          dependencies: { system: [], nativeAddons: ['better-sqlite3', 'sharp@^0.34.0'] },
        },
        { 'bundle.js': '1;' },
      );

      await install();

      const installed = npmInstallArgs().flat();
      expect(installed).toContain('better-sqlite3');
      expect(installed.some((arg) => arg.startsWith('sharp'))).toBe(false);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('npm install -- "sharp@^0.34.0"'));
      expect(registerApp).toHaveBeenCalled();
    });

    it('removes a declined addon an earlier install saved, before npm installs from package.json', async () => {
      setTerminal(true);
      confirmPrompt.mockResolvedValue(false);
      const installDir = path.join(appsDir, 'demo-app');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(
        path.join(installDir, 'package.json'),
        JSON.stringify({
          name: 'demo-app',
          dependencies: { 'better-sqlite3': '^12.10.0', sharp: '^0.34.0', other: '1.0.0' },
          optionalDependencies: { sharp: '^0.34.0' },
        }),
        'utf-8',
      );
      const savedAtInstall: unknown[] = [];
      (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
        if (cmd === 'npm' && args[0] === 'install') {
          savedAtInstall.push(JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf-8')));
        }
      });
      writePackage(
        {
          name: 'demo-app',
          bundle: 'bundle.js',
          dependencies: { system: [], nativeAddons: ['better-sqlite3', 'sharp@^0.34.0'] },
        },
        { 'bundle.js': '1;' },
      );

      await install();

      expect(savedAtInstall[0]).toEqual({
        name: 'demo-app',
        dependencies: { 'better-sqlite3': '^12.10.0', other: '1.0.0' },
        optionalDependencies: {},
      });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('skipped native addons sharp@^0.34.0'));
    });

    it('leaves package.json as it is when no addon is declined', async () => {
      const installDir = path.join(appsDir, 'demo-app');
      fs.mkdirSync(installDir, { recursive: true });
      const saved = JSON.stringify({ name: 'demo-app', dependencies: { sharp: '^0.34.0' } });
      fs.writeFileSync(path.join(installDir, 'package.json'), saved, 'utf-8');
      writePackage(
        { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: ['sharp@^0.34.0'] } },
        { 'bundle.js': '1;' },
      );

      await install({ yes: true } as Partial<ParsedArgs>);

      expect(fs.readFileSync(path.join(installDir, 'package.json'), 'utf-8')).toBe(saved);
    });

    it('stops the install when the prompt is cancelled', async () => {
      setTerminal(true);
      confirmPrompt.mockResolvedValue(Symbol('cancel'));

      await expect(selectNativeAddons(['sharp'], { _: [] })).rejects.toThrow(/Install cancelled/);
    });

    it('installs the addons with --yes, without asking', async () => {
      setTerminal(true);

      await expect(selectNativeAddons(['sharp'], { _: [], yes: true })).resolves.toEqual({
        install: ['sharp'],
        skipped: [],
      });
      expect(confirmPrompt).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('without a terminal, installs the addons as before and warns', async () => {
      await expect(selectNativeAddons(['sharp'], { _: [] })).resolves.toEqual({ install: ['sharp'], skipped: [] });
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('--confirm-addons'));
      expect(confirmPrompt).not.toHaveBeenCalled();
    });

    describe('a declined addon that is also a runtime package', () => {
      function writeApp(nativeAddons: string[], projectPackage: Record<string, unknown>): void {
        writePackage(
          { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons } },
          { 'bundle.js': '1;', 'package.json': JSON.stringify(projectPackage) },
        );
      }

      it('is left out of the optional installs, and the notice names it as skipped', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writeApp(['better-sqlite3', 'ioredis@^5.4.0'], { optionalDependencies: { ioredis: '^5.4.0' } });

        await install();

        const calls = npmInstallArgs();
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('better-sqlite3');
        expect(calls.flat().some((arg) => arg.startsWith('ioredis'))).toBe(false);
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('skipped native addons ioredis@^5.4.0'));
        expect(registerApp).toHaveBeenCalled();
      });

      it('is left out with --confirm-addons and no terminal', async () => {
        writeApp(['ioredis'], { optionalDependencies: { ioredis: '^5.4.0', openai: '^4.0.0' } });

        await install({ confirmAddons: true } as Partial<ParsedArgs>);

        const calls = npmInstallArgs();
        expect(calls.flat().some((arg) => arg.startsWith('ioredis'))).toBe(false);
        expect(calls[1]).toEqual(['install', '--save-optional', '--install-links', '--silent', '--', 'openai@^4.0.0']);
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('skipped native addons ioredis;'));
      });

      it.each([
        ['ioredis', 'ioredis', { dependencies: { ioredis: '^5.4.0' } }],
        ['@frontmcp/sdk', '@frontmcp/sdk@1.0.0', {}],
        ['reflect-metadata', 'reflect-metadata', {}],
      ])('stops the install before anything is written when the app needs %s', async (name, addon, project) => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writeApp([addon], project);

        await expect(install()).rejects.toThrow(
          new RegExp(`The app needs ${name} at runtime.*Nothing was installed.*pass --yes`, 's'),
        );
        expect(runCmd).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(appsDir, 'demo-app'))).toBe(false);
        expect(registerApp).not.toHaveBeenCalled();
      });

      it('asks nothing about a skipped addon that the project installs from a local folder', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        fs.mkdirSync(path.join(packageDir, 'vendor', 'ioredis'), { recursive: true });
        writeApp(['ioredis'], { optionalDependencies: { ioredis: 'file:./vendor/ioredis' } });

        await install();

        expect(confirmPrompt).toHaveBeenCalledTimes(1);
        expect(confirmPrompt).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('native addons') }),
        );
        expect(
          npmInstallArgs()
            .flat()
            .some((arg) => arg.startsWith('ioredis')),
        ).toBe(false);
        expect(registerApp).toHaveBeenCalled();
      });

      it('without a terminal and with --confirm-addons, skips that addon without refusing the install for its local folder', async () => {
        fs.mkdirSync(path.join(packageDir, 'vendor', 'ioredis'), { recursive: true });
        writeApp(['ioredis'], { optionalDependencies: { ioredis: 'file:./vendor/ioredis' } });

        await install({ confirmAddons: true } as Partial<ParsedArgs>);

        expect(
          npmInstallArgs()
            .flat()
            .some((arg) => arg.startsWith('ioredis')),
        ).toBe(false);
        expect(registerApp).toHaveBeenCalled();
      });

      it('still asks about the local packages that will be installed', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        for (const vendored of ['vendor/ioredis', 'vendor/sdk']) {
          fs.mkdirSync(path.join(packageDir, vendored), { recursive: true });
        }
        writeApp(['ioredis'], {
          dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' },
          optionalDependencies: { ioredis: 'file:./vendor/ioredis' },
        });

        await expect(install()).rejects.toThrow('The app needs @frontmcp/sdk at runtime');

        expect(confirmPrompt).toHaveBeenCalledTimes(2);
        expect(confirmPrompt).toHaveBeenLastCalledWith(
          expect.objectContaining({
            message: 'demo-app installs @frontmcp/sdk from a local folder, which runs its install scripts. Install it?',
          }),
        );
        expect(runCmd).not.toHaveBeenCalled();
      });

      it('with --yes, installs the addon and the runtime package as before', async () => {
        writeApp(['ioredis'], { optionalDependencies: { ioredis: '^5.4.0' } });

        await install({ yes: true } as Partial<ParsedArgs>);

        const calls = npmInstallArgs();
        expect(calls[0]).toContain('ioredis');
        expect(calls[1]).toEqual(['install', '--save-optional', '--install-links', '--silent', '--', 'ioredis@^5.4.0']);
      });

      it('once confirmed in a terminal, installs the addon and the runtime package as before', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(true);
        writeApp(['ioredis'], { dependencies: { ioredis: '^5.4.0' } });

        await install();

        expect(npmInstallArgs()[0]).toEqual(expect.arrayContaining(['ioredis@^5.4.0', 'ioredis']));
        expect(registerApp).toHaveBeenCalled();
      });
    });

    describe('the saved package.json when npm does not finish', () => {
      const savedPackage = JSON.stringify({
        name: 'demo-app',
        dependencies: { '@frontmcp/sdk': '1.0.0', sharp: '^0.34.0' },
      });

      function declineSharpOnReinstall(): string {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        const installDir = path.join(appsDir, 'demo-app');
        fs.mkdirSync(installDir, { recursive: true });
        fs.writeFileSync(path.join(installDir, 'package.json'), savedPackage, 'utf-8');
        writePackage(
          { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: ['sharp@^0.34.0'] } },
          { 'bundle.js': '1;' },
        );
        return path.join(installDir, 'package.json');
      }

      it('is put back as it was when npm install fails', async () => {
        const file = declineSharpOnReinstall();
        const seenByNpm: string[] = [];
        (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd !== 'npm' || args[0] !== 'install') return;
          seenByNpm.push(fs.readFileSync(file, 'utf-8'));
          throw new Error('npm exited with code 1');
        });

        await expect(install()).rejects.toThrow('npm exited with code 1');

        expect(JSON.parse(seenByNpm[0]).dependencies).toEqual({ '@frontmcp/sdk': '1.0.0' });
        expect(fs.readFileSync(file, 'utf-8')).toBe(savedPackage);
        expect(registerApp).not.toHaveBeenCalled();
      });

      it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
        'is put back as it was when %s arrives during npm install, and the signal then ends the process',
        async (signal) => {
          const file = declineSharpOnReinstall();
          const listenersBefore = process.listenerCount(signal);
          let restoredBeforeKill: string | undefined;
          const kill = jest.spyOn(process, 'kill').mockImplementation(() => {
            restoredBeforeKill = fs.readFileSync(file, 'utf-8');
            return true;
          });
          (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
            if (cmd !== 'npm' || args[0] !== 'install') return;
            process.emit(signal, signal);
            throw new Error(`npm exited with signal ${signal}`);
          });

          await expect(install()).rejects.toThrow(`npm exited with signal ${signal}`);

          expect(kill).toHaveBeenCalledWith(process.pid, signal);
          expect(restoredBeforeKill).toBe(savedPackage);
          expect(fs.readFileSync(file, 'utf-8')).toBe(savedPackage);
          expect(process.listenerCount(signal)).toBe(listenersBefore);
        },
      );

      it('forwards the signal to npm and puts the file back only once npm has exited', async () => {
        const file = declineSharpOnReinstall();
        const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
        let forwarded: unknown;
        let restoredWhileNpmRan: boolean | undefined;
        (runCmd as jest.Mock).mockImplementation(
          async (cmd: string, args: string[], opts: { signal?: AbortSignal }) => {
            if (cmd !== 'npm' || args[0] !== 'install') return;
            process.emit('SIGTERM', 'SIGTERM');
            forwarded = opts.signal?.aborted ? opts.signal.reason : undefined;
            await new Promise((resolve) => setTimeout(resolve, 20));
            restoredWhileNpmRan = fs.readFileSync(file, 'utf-8') === savedPackage;
            // npm saves its own package.json as it stops.
            fs.writeFileSync(file, JSON.stringify({ name: 'demo-app', dependencies: { '@frontmcp/sdk': '1.0.0' } }));
            throw Object.assign(new Error('npm was stopped'), { name: 'AbortError' });
          },
        );

        await expect(install()).rejects.toThrow('npm was stopped');

        expect(forwarded).toBe('SIGTERM');
        expect(restoredWhileNpmRan).toBe(false);
        expect(fs.readFileSync(file, 'utf-8')).toBe(savedPackage);
        expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
      });

      it('finishes the edit before putting the file back when a signal arrives during it, and does not run npm', async () => {
        const file = declineSharpOnReinstall();
        const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
        const actualWrite = jest.requireActual('@frontmcp/utils').writeFileAtomic as typeof writeFileAtomic;
        (writeFileAtomic as jest.Mock).mockImplementationOnce(async (...args: Parameters<typeof writeFileAtomic>) => {
          process.emit('SIGINT', 'SIGINT');
          await new Promise((resolve) => setTimeout(resolve, 20));
          await actualWrite(...args);
        });
        const npm = jest.fn(async () => undefined);

        await expect(installWithoutSavedDependencies(path.dirname(file), ['sharp'], npm)).rejects.toThrow(
          'Install stopped by SIGINT.',
        );

        expect(npm).not.toHaveBeenCalled();
        expect(fs.readFileSync(file, 'utf-8')).toBe(savedPackage);
        expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
      });

      it('puts the file back and ends the process when a signal arrives as npm finishes', async () => {
        const file = declineSharpOnReinstall();
        const listenersBefore = process.listenerCount('SIGHUP');
        let listenersAtKill: number | undefined;
        const kill = jest.spyOn(process, 'kill').mockImplementation(() => {
          listenersAtKill = process.listenerCount('SIGHUP');
          return true;
        });

        await installWithoutSavedDependencies(path.dirname(file), ['sharp'], async () => {
          process.emit('SIGHUP', 'SIGHUP');
        });

        expect(fs.readFileSync(file, 'utf-8')).toBe(savedPackage);
        expect(kill).toHaveBeenCalledWith(process.pid, 'SIGHUP');
        // The signal sent again must reach the default handler, which ends the process.
        expect(listenersAtKill).toBe(listenersBefore);
      });

      it('finishes writing the edited file before npm install starts', async () => {
        const file = declineSharpOnReinstall();
        const actualWrite = jest.requireActual('@frontmcp/utils').writeFileAtomic as typeof writeFileAtomic;
        (writeFileAtomic as jest.Mock).mockImplementationOnce(async (...args: Parameters<typeof writeFileAtomic>) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await actualWrite(...args);
        });
        const seenByNpm: string[] = [];
        (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd === 'npm' && args[0] === 'install') seenByNpm.push(fs.readFileSync(file, 'utf-8'));
        });

        await install();

        expect(JSON.parse(seenByNpm[0]).dependencies).toEqual({ '@frontmcp/sdk': '1.0.0' });
      });

      it('keeps the edited file and stops listening for signals once npm install succeeds', async () => {
        const file = declineSharpOnReinstall();
        const listenersBefore = process.listenerCount('SIGINT');

        await install();

        expect(JSON.parse(fs.readFileSync(file, 'utf-8')).dependencies).toEqual({ '@frontmcp/sdk': '1.0.0' });
        expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
        expect(registerApp).toHaveBeenCalled();
      });
    });

    describe('a declined addon that npm installs as a dependency of another package', () => {
      function writeInstalled(installDir: string, lock: unknown, lockFile = 'package-lock.json'): void {
        fs.mkdirSync(path.join(installDir, 'node_modules', 'sharp'), { recursive: true });
        fs.writeFileSync(path.join(installDir, 'node_modules', 'sharp', 'package.json'), '{}', 'utf-8');
        if (lock !== undefined) {
          fs.mkdirSync(path.dirname(path.join(installDir, lockFile)), { recursive: true });
          fs.writeFileSync(path.join(installDir, lockFile), JSON.stringify(lock), 'utf-8');
        }
      }

      const lockWithImageKit = {
        packages: {
          '': { dependencies: { 'image-kit': '^1.0.0' } },
          'node_modules/image-kit': { dependencies: { sharp: '^0.34.0' } },
          'node_modules/sharp': {},
        },
      };

      it('is reported as installed as a dependency of the package that needs it, not as skipped', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writePackage(
          {
            name: 'demo-app',
            bundle: 'bundle.js',
            dependencies: { system: [], nativeAddons: ['sharp@^0.34.0', 'canvas'] },
          },
          { 'bundle.js': '1;' },
        );
        (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd === 'npm' && args[0] === 'install') writeInstalled(path.join(appsDir, 'demo-app'), lockWithImageKit);
        });

        await install();

        const logged = (console.log as jest.Mock).mock.calls.map(([line]) => String(line));
        expect(logged).toContainEqual(
          expect.stringContaining(
            'native addon sharp was not confirmed, and was installed as a dependency of image-kit; it stays installed',
          ),
        );
        const skippedLine = logged.find((line) => line.includes('skipped native addons'));
        expect(skippedLine).toContain('skipped native addons canvas;');
        expect(skippedLine).not.toContain('sharp');
        expect(fs.existsSync(path.join(appsDir, 'demo-app', 'node_modules', 'sharp'))).toBe(true);
      });

      it('finds the dependents in a nested tree, scoped names included', async () => {
        const installDir = path.join(homeDir, 'nested');
        const nested = path.join(installDir, 'node_modules', '@img', 'kit', 'node_modules', '@img', 'sharp-native');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(nested, 'package.json'), '{}', 'utf-8');
        writeInstalled(installDir, {
          packages: {
            '': {},
            'node_modules/@img/kit': { optionalDependencies: { '@img/sharp-native': '1.0.0' } },
            'node_modules/@img/kit/node_modules/@img/sharp-native': {},
            'node_modules/viewer': { peerDependencies: { '@img/sharp-native': '*' } },
          },
        });

        await expect(findInstalledDeclinedAddons(installDir, ['@img/sharp-native', 'canvas'])).resolves.toEqual(
          new Map([['@img/sharp-native', ['@img/kit', 'viewer']]]),
        );
      });

      it('does not count a lockfile entry whose package npm left off the disk', async () => {
        // npm keeps the entry of an optional dependency it skipped, for example one restricted to another OS.
        const installDir = path.join(homeDir, 'skipped-optional');
        fs.mkdirSync(installDir, { recursive: true });
        fs.writeFileSync(
          path.join(installDir, 'package-lock.json'),
          JSON.stringify({
            packages: {
              '': { dependencies: { 'image-kit': '^1.0.0' } },
              'node_modules/image-kit': { optionalDependencies: { sharp: '^0.34.0' } },
              'node_modules/sharp': { optional: true, os: ['no-such-os'] },
              'node_modules/image-kit/node_modules/canvas': { optional: true, os: ['no-such-os'] },
            },
          }),
          'utf-8',
        );

        await expect(findInstalledDeclinedAddons(installDir, ['sharp', 'canvas'])).resolves.toEqual(new Map());
      });

      it('reports an addon npm skipped as skipped, with the command that adds it', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writePackage(
          { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: ['sharp@^0.34.0'] } },
          { 'bundle.js': '1;' },
        );
        (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd !== 'npm' || args[0] !== 'install') return;
          // The lockfile names sharp, but npm did not install it.
          fs.writeFileSync(
            path.join(appsDir, 'demo-app', 'package-lock.json'),
            JSON.stringify(lockWithImageKit),
            'utf-8',
          );
        });

        await install();

        const logged = (console.log as jest.Mock).mock.calls.map(([line]) => String(line));
        expect(logged).toContainEqual(expect.stringContaining('skipped native addons sharp@^0.34.0;'));
        expect(logged).not.toContainEqual(expect.stringContaining('was installed as a dependency'));
      });

      it('reads the hidden lockfile when there is no package-lock.json', async () => {
        const installDir = path.join(homeDir, 'hidden-lock');
        writeInstalled(installDir, lockWithImageKit, path.join('node_modules', '.package-lock.json'));

        await expect(findInstalledDeclinedAddons(installDir, ['sharp'])).resolves.toEqual(
          new Map([['sharp', ['image-kit']]]),
        );
      });

      it('without a lockfile, reports an addon in node_modules with no dependents', async () => {
        const installDir = path.join(homeDir, 'no-lock');
        writeInstalled(installDir, undefined);

        await expect(findInstalledDeclinedAddons(installDir, ['sharp', 'canvas'])).resolves.toEqual(
          new Map([['sharp', []]]),
        );
      });

      it('says "another package" when it cannot tell which package needs the addon', async () => {
        setTerminal(true);
        confirmPrompt.mockResolvedValue(false);
        writePackage(
          { name: 'demo-app', bundle: 'bundle.js', dependencies: { system: [], nativeAddons: ['sharp'] } },
          { 'bundle.js': '1;' },
        );
        (runCmd as jest.Mock).mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd === 'npm' && args[0] === 'install') writeInstalled(path.join(appsDir, 'demo-app'), undefined);
        });

        await install();

        expect(console.log).toHaveBeenCalledWith(
          expect.stringContaining('native addon sharp was not confirmed, and was installed as a dependency of another'),
        );
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('skipped native addons'));
      });
    });

    describe('finalInstallPackages', () => {
      const runtime = {
        required: ['@frontmcp/sdk@1.0.0', 'reflect-metadata@^0.2.2', 'openai@^4.0.0'],
        optional: ['ioredis@^5.4.0', '@frontmcp/storage-sqlite@^1.15.0'],
      };

      it('adds the confirmed addons and keeps every runtime package when none is declined', () => {
        expect(finalInstallPackages(runtime, { install: ['better-sqlite3', 'sharp'], skipped: [] })).toEqual({
          required: [...runtime.required, 'better-sqlite3', 'sharp'],
          optional: runtime.optional,
        });
      });

      it('leaves a declined name out of the optional list', () => {
        expect(
          finalInstallPackages(runtime, { install: ['better-sqlite3'], skipped: ['ioredis@^5', 'sharp'] }),
        ).toEqual({
          required: [...runtime.required, 'better-sqlite3'],
          optional: ['@frontmcp/storage-sqlite@^1.15.0'],
        });
      });

      it('matches scoped names by the whole name', () => {
        expect(
          finalInstallPackages(runtime, { install: [], skipped: ['@frontmcp/storage-sqlite', '@other/ioredis'] })
            .optional,
        ).toEqual(['ioredis@^5.4.0']);
      });

      it('names each declined package the app needs', () => {
        expect(() =>
          finalInstallPackages(runtime, { install: [], skipped: ['openai@^4', 'reflect-metadata', 'sharp'] }),
        ).toThrow(/The app needs reflect-metadata, openai at runtime/);
      });
    });

    it('without a terminal and with --confirm-addons, skips the unconfirmed addons', async () => {
      await expect(
        selectNativeAddons(['better-sqlite3', 'sharp'], { _: [], confirmAddons: true } as ParsedArgs),
      ).resolves.toEqual({ install: ['better-sqlite3'], skipped: ['sharp'] });
      expect(confirmPrompt).not.toHaveBeenCalled();
    });
  });
});
