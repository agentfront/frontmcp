/**
 * E2E coverage for issue #1577 — `frontmcp upgrade --dry-run` through the built CLI binary.
 *
 * A 1.13 project is given an exact `--to` version, so the run needs no registry.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runFrontmcpCli } from './helpers/exec-cli';

const PACKAGE_JSON = JSON.stringify(
  { name: 'upgrade-sample', dependencies: { '@frontmcp/sdk': '^1.13.2' }, devDependencies: { frontmcp: '1.13.2' } },
  null,
  2,
);
const AUTH_TEST =
  "import { MockOAuthServer } from '@frontmcp/testing';\nexport const oauth = new MockOAuthServer(factory);\n";

describe('frontmcp upgrade --dry-run (issue #1577)', () => {
  let projectDir: string;

  beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-1577-upgrade-'));
    fs.writeFileSync(path.join(projectDir, 'package.json'), PACKAGE_JSON);
    fs.writeFileSync(path.join(projectDir, 'package-lock.json'), '{}');
    fs.mkdirSync(path.join(projectDir, 'test'));
    fs.writeFileSync(path.join(projectDir, 'test', 'auth.spec.ts'), AUTH_TEST);
  });

  afterAll(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('prints the bumps, the automatic fixes and the changes to read by hand, and writes nothing', () => {
    const { stdout, stderr, exitCode } = runFrontmcpCli(
      ['upgrade', '--dry-run', '--to', '1.14.0'],
      { NO_COLOR: '1' },
      projectDir,
    );

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('FrontMCP 1.13.2 -> 1.14.0 (npm)');
    expect(stdout).toContain('@frontmcp/sdk ^1.13.2 -> ^1.14.0');
    expect(stdout).toContain('frontmcp 1.13.2 -> 1.14.0');
    expect(stdout).toContain('BC-059 mock-oauth-server-lenient: 1 file');
    expect(stdout).toContain('BREAKING_CHANGES.v1.md#bc-058-');
    expect(stdout).toContain('Would write 2 files and run `npm install`.');
    expect(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).toBe(PACKAGE_JSON);
    expect(fs.readFileSync(path.join(projectDir, 'test', 'auth.spec.ts'), 'utf8')).toBe(AUTH_TEST);
  });

  it('exits 1 with a message in a folder without FrontMCP packages', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-1577-empty-'));
    fs.writeFileSync(path.join(emptyDir, 'package.json'), '{"dependencies":{}}');
    try {
      const { stderr, exitCode } = runFrontmcpCli(
        ['upgrade', '--dry-run', '--to', '1.14.0'],
        { NO_COLOR: '1' },
        emptyDir,
      );
      expect(exitCode).toBe(1);
      expect(stderr).toContain('No @frontmcp/* or frontmcp package in package.json.');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

/**
 * `frontmcp upgrade` across majors through the built CLI, with the 1.x and 2.0 catalogs it ships.
 *
 * A CLI only moves a project up to its own version, and this one is built as 1.15.x until 2.0 is released, so these
 * tests run a copy of the build whose package.json says 2.0.0. The copy sits under the repository's `tmp/`, so it
 * loads its dependencies and TypeScript from the repository's node_modules as the build itself does.
 */
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const BUILT_CLI = path.join(REPO_ROOT, 'libs', 'cli', 'dist');

const WIDGET = "export const ui = { template: '<p>status</p>', servingMode: 'hybrid' };\n";
const APPS =
  "import { App, FrontMcp } from '@frontmcp/sdk';\n" +
  "@FrontMcp({ info: { name: 'demo', version: '1.0.0' }, redis: { provider: 'vercel-kv' }, apps: [App.esm('@acme/status-tools@^1')] })\n" +
  'export default class Server {}\n';

interface CliRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function copyCliAs(version: string): string {
  const copy = fs.mkdtempSync(path.join(REPO_ROOT, 'tmp', `frontmcp-cli-${version}-`));
  fs.cpSync(BUILT_CLI, copy, { recursive: true });
  const manifestFile = path.join(copy, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { version: string };
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version }, null, 2));
  return copy;
}

function runCli(cli: string, args: string[], cwd: string, env: Record<string, string> = {}): CliRun {
  try {
    const stdout = execFileSync('node', [path.join(cli, 'src', 'core', 'cli.js'), ...args], {
      cwd,
      timeout: 60000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_ENV: 'test', NO_COLOR: '1', ...env },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (error: unknown) {
    const failed = error as { stdout?: string; stderr?: string; status?: number };
    return { stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', exitCode: failed.status ?? 1 };
  }
}

function createProject(frontmcpVersion: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-upgrade-v2-'));
  const manifest = {
    name: 'upgrade-v2-sample',
    dependencies: { '@frontmcp/sdk': `^${frontmcpVersion}` },
    devDependencies: { frontmcp: frontmcpVersion },
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src', 'widget.ts'), WIDGET);
  fs.writeFileSync(path.join(dir, 'src', 'main.ts'), APPS);
  fs.writeFileSync(path.join(dir, 'test', 'auth.spec.ts'), AUTH_TEST);
  return dir;
}

function read(dir: string, file: string): string {
  return fs.readFileSync(path.join(dir, file), 'utf8');
}

describe('frontmcp upgrade across majors (1.x and 2.0 catalogs)', () => {
  const itWithShellStub = process.platform === 'win32' ? it.skip : it;
  let cli: string;
  const projects: string[] = [];

  beforeAll(() => {
    expect(fs.readdirSync(BUILT_CLI)).toEqual(
      expect.arrayContaining(['breaking-changes.v1.json', 'breaking-changes.v2.json']),
    );
    fs.mkdirSync(path.join(REPO_ROOT, 'tmp'), { recursive: true });
    cli = copyCliAs('2.0.0');
  });

  afterAll(() => {
    fs.rmSync(cli, { recursive: true, force: true });
    for (const dir of projects) fs.rmSync(dir, { recursive: true, force: true });
  });

  itWithShellStub("moves a 1.x project to 2.0: the 1.x fixes, then 'hybrid', App.esm() and Vercel KV rewritten", () => {
    const projectDir = createProject('1.13.2');
    projects.push(projectDir);
    const manifest = JSON.parse(read(projectDir, 'package.json'));
    manifest.dependencies.ioredis = '^5.4.0';
    manifest.dependencies.pino = '^8.21.0';
    manifest.devDependencies.jest = '~29.7.0';
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    const binDir = path.join(projectDir, '.stub-bin');
    const installLog = path.join(projectDir, '.install-ran');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'npm'), `#!/bin/sh\necho "npm $*" > "${installLog}"\n`, { mode: 0o755 });

    const { stdout, stderr, exitCode } = runCli(cli, ['upgrade', '--to', '2.0.0'], projectDir, {
      PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    });

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('FrontMCP 1.13.2 -> 2.0.0 (npm)');
    expect(stdout).toContain('Applied 4 automatic fixes:');
    const fixLines = stdout.split('\n').filter((line) => /^ {2}BC\d*-\d+ [a-z0-9-]+: \d+ files?$/.test(line));
    expect(fixLines).toEqual([
      '  BC-059 mock-oauth-server-lenient: 1 file',
      '  BC2-043 serving-mode-hybrid: 1 file',
      '  BC2-044 esm-app-namespace: 1 file',
      '  BC2-052 vercel-kv-to-upstash: 1 file',
    ]);
    expect(stdout).toContain('BREAKING_CHANGES.v1.md#bc-058-');
    expect(stdout).toContain('BREAKING_CHANGES.v2.md#bc2-001-');
    expect(stdout).not.toContain('BREAKING_CHANGES.v1.md#bc2-');

    expect(read(projectDir, 'src/widget.ts')).toBe(WIDGET.replace("'hybrid'", "'static'"));
    expect(read(projectDir, 'src/main.ts')).toContain(
      "App.esm('@acme/status-tools@^1', { namespace: '@acme/status-tools' })",
    );
    expect(read(projectDir, 'src/main.ts')).toContain(
      "redis: { provider: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] }",
    );
    expect(read(projectDir, 'test/auth.spec.ts')).toContain("{ pkce: 'lenient', resourceIndicators: false }");
    expect(JSON.parse(read(projectDir, 'package.json'))).toEqual({
      ...manifest,
      dependencies: { '@frontmcp/sdk': '^2.0.0', ioredis: '^6.2.0', pino: '^9.0.0' },
      devDependencies: { frontmcp: '2.0.0', jest: '~30.0.0' },
    });
    expect(stdout).toContain('Peers raised to the range 2.0.0 takes (3)');
    expect(stdout).toContain('package.json  ioredis ^5.4.0 -> ^6.2.0  (BC2-195)');
    expect(stdout).toContain('package.json  pino ^8.21.0 -> ^9.0.0  (BC2-202)');
    expect(stdout).toContain('package.json  jest ~29.7.0 -> ~30.0.0  (BC2-204)');
    expect(read(projectDir, '.install-ran').trim()).toBe('npm install');
  });

  it('runs no 1.x fix for a project on a 2.0.0 pre-release, only the 2.0 fixes', () => {
    const projectDir = createProject('2.0.0-rc.1');
    projects.push(projectDir);

    const { stdout, stderr, exitCode } = runCli(cli, ['upgrade', '--dry-run', '--to', '2.0.0'], projectDir);

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('FrontMCP 2.0.0-rc.1 -> 2.0.0 (npm)');
    expect(stdout).toContain('Would apply 3 automatic fixes:');
    expect(stdout).toContain('BC2-043 serving-mode-hybrid: 1 file');
    expect(stdout).toContain('BC2-044 esm-app-namespace: 1 file');
    expect(stdout).toContain('BC2-052 vercel-kv-to-upstash: 1 file');
    expect(stdout).not.toContain('mock-oauth-server-lenient');
    expect(stdout).not.toContain('BREAKING_CHANGES.v1.md');
    expect(stdout).not.toMatch(/^ {2}BC-\d+/m);
    expect(read(projectDir, 'src/widget.ts')).toBe(WIDGET);
    expect(read(projectDir, 'test/auth.spec.ts')).toBe(AUTH_TEST);
  });

  itWithShellStub('removes auth.reopenEndedSessions, the 1.15 option 2.0 no longer takes', () => {
    const projectDir = createProject('2.0.0-rc.1');
    projects.push(projectDir);
    const server =
      "import { FrontMcp } from '@frontmcp/sdk';\n" +
      "@FrontMcp({ apps: [], auth: { mode: 'public', reopenEndedSessions: false } })\n" +
      'export default class Server {}\n';
    fs.writeFileSync(path.join(projectDir, 'src', 'public-server.ts'), server);
    const binDir = path.join(projectDir, '.stub-bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const { stdout, stderr, exitCode } = runCli(cli, ['upgrade', '--to', '2.0.0'], projectDir, {
      PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    });

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('BC2-157 reopen-ended-sessions: 1 file');
    expect(read(projectDir, 'src/public-server.ts')).toContain("auth: { mode: 'public' } })");
    expect(read(projectDir, 'src/public-server.ts')).not.toContain('reopenEndedSessions');
  });

  itWithShellStub(
    'follows Remember options held in a variable, adds @upstash/redis, and keeps code a namespace runs',
    () => {
      const projectDir = createProject('2.0.0-rc.1');
      projects.push(projectDir);
      const manifestFile = path.join(projectDir, 'package.json');
      const manifest = JSON.parse(read(projectDir, 'package.json')) as { dependencies: Record<string, string> };
      manifest.dependencies['@vercel/kv'] = '^3.0.0';
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
      const remember =
        "import { RememberPlugin } from '@frontmcp/plugin-remember';\n" +
        "const remember = { type: 'vercel-kv' as const };\n" +
        'export const plugins = [RememberPlugin.init(remember)];\n';
      const mounts =
        "import { App } from '@frontmcp/sdk';\n" +
        "export const configured = App.esm('@acme/tools', { namespace: void configure() });\n" +
        "export function mount(undefined: string) { return App.esm('@acme/other', { namespace: undefined }); }\n";
      fs.writeFileSync(path.join(projectDir, 'src', 'remember.ts'), remember);
      fs.writeFileSync(path.join(projectDir, 'src', 'mounts.ts'), mounts);
      const binDir = path.join(projectDir, '.stub-bin');
      fs.mkdirSync(binDir);
      fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const { stdout, stderr, exitCode } = runCli(cli, ['upgrade', '--to', '2.0.0'], projectDir, {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      });

      expect(stderr).toBe('');
      expect(exitCode).toBe(0);
      expect(read(projectDir, 'src/remember.ts')).toContain(
        "const remember = { type: 'upstash' as const, url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] };",
      );
      expect(read(projectDir, 'src/mounts.ts')).toBe(mounts);
      expect(stdout).toContain('src/mounts.ts:2  BC2-044:');
      expect(JSON.parse(read(projectDir, 'package.json')).dependencies).toMatchObject({
        '@vercel/kv': '^3.0.0',
        '@upstash/redis': '^1.41.1',
      });
    },
  );

  it('runs no fix at all for a project on 2.0.0 that is already at the target', () => {
    const projectDir = createProject('2.0.0');
    projects.push(projectDir);

    const { stdout, exitCode } = runCli(cli, ['upgrade', '--dry-run', '--to', '2.0.0'], projectDir);

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe('Every FrontMCP package is already at 2.0.0; nothing to upgrade.');
  });
});

/** A registry on this machine, in a process of its own: `runCli` waits for npm without giving the event loop back. */
const REGISTRY = `
const packages = JSON.parse(process.env.REGISTRY_PACKAGES);
const server = require('node:http').createServer((request, response) => {
  const found = packages[decodeURIComponent(request.url.slice(1))];
  response.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(found || {}));
});
// (Not console.log: with FORCE_COLOR it writes a number in color)
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
`;

type Manifest = Record<string, unknown>;

function packument(name: string, versions: string[], manifest: Manifest = {}): Manifest {
  const dist = (version: string) => ({ tarball: `http://127.0.0.1:9/${name}-${version}.tgz` });
  return {
    name,
    'dist-tags': { latest: versions[versions.length - 1] },
    versions: Object.fromEntries(
      versions.map((version) => [version, { name, version, dist: dist(version), ...manifest }]),
    ),
  };
}

describe('frontmcp upgrade, then npm install, with an ioredis the project pins', () => {
  let registry: ChildProcess;
  let npmEnv: Record<string, string>;
  let workDir: string;
  let cli: string;

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-upgrade-npm-'));
    fs.mkdirSync(path.join(REPO_ROOT, 'tmp'), { recursive: true });
    cli = copyCliAs('2.0.0');
    const sdk = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'libs', 'sdk', 'package.json'), 'utf8')) as {
      peerDependencies: { ioredis: string };
    };
    const minimum = sdk.peerDependencies.ioredis.replace('^', '');
    const packages = {
      '@frontmcp/sdk': packument('@frontmcp/sdk', ['2.0.0'], {
        peerDependencies: { ioredis: sdk.peerDependencies.ioredis },
        peerDependenciesMeta: { ioredis: { optional: true } },
      }),
      frontmcp: packument('frontmcp', ['2.0.0']),
      ioredis: packument('ioredis', ['5.11.1', '6.0.0', '6.1.1', minimum]),
    };
    registry = spawn('node', ['-e', REGISTRY], {
      env: { ...process.env, REGISTRY_PACKAGES: JSON.stringify(packages) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [port] = (await once(registry.stdout as NodeJS.ReadableStream, 'data')) as [Buffer];
    npmEnv = {
      npm_config_registry: `http://127.0.0.1:${String(port).trim()}/`,
      npm_config_userconfig: path.join(workDir, 'npmrc'),
      npm_config_cache: path.join(workDir, 'cache'),
      npm_config_package_lock_only: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
    };
  });

  afterAll(() => {
    registry?.kill();
    fs.rmSync(workDir, { recursive: true, force: true });
    if (cli) fs.rmSync(cli, { recursive: true, force: true });
  });

  function projectWith(frontmcpVersion: string, ioredis: string): string {
    const dir = fs.mkdtempSync(path.join(workDir, 'project-'));
    const manifest = {
      name: 'upgrade-npm-sample',
      dependencies: { '@frontmcp/sdk': `^${frontmcpVersion}`, ioredis },
      devDependencies: { frontmcp: frontmcpVersion },
    };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    return dir;
  }

  it.each([
    ['an exact version', '5.11.1'],
    ['a ~ range', '~5.11.1'],
    ['a ^ range', '^5.11.1'],
    ['an exact version of an earlier 6', '6.1.1'],
  ])('installs for %s', (_pin, ioredis) => {
    const dir = projectWith(ioredis.startsWith('6') ? '2.0.0-rc.1' : '1.15.9', ioredis);

    const { stdout, stderr, exitCode } = runCli(cli, ['upgrade', '--to', '2.0.0'], dir, npmEnv);

    expect({ stderr, exitCode }).toEqual({ stderr: '', exitCode: 0 });
    expect(stdout).toContain('Done: FrontMCP 2.0.0 is installed.');
    const lock = JSON.parse(read(dir, 'package-lock.json')) as { packages: Record<string, { version: string }> };
    const { peerDependencies } = JSON.parse(read(REPO_ROOT, 'libs/sdk/package.json'));
    expect(`^${lock.packages['node_modules/ioredis'].version}`).toBe(peerDependencies.ioredis);
  });

  it('checks what npm refuses: 2.0 beside a pin the upgrade did not raise', () => {
    const dir = projectWith('2.0.0', '6.1.1');

    const install = () =>
      execFileSync('npm', ['install'], { cwd: dir, env: { ...process.env, ...npmEnv }, stdio: 'pipe' });

    expect(install).toThrow(/ERESOLVE/);
  });
});

describe('frontmcp upgrade --guide', () => {
  it('prints the upgrade guide the built CLI ships, in a folder with no project', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-upgrade-guide-'));
    try {
      expect(fs.readdirSync(BUILT_CLI)).toContain('UPGRADE_GUIDE.v2.md');

      const { stdout, stderr, exitCode } = runCli(BUILT_CLI, ['upgrade', '--guide'], emptyDir);

      expect({ stderr, exitCode }).toEqual({ stderr: '', exitCode: 0 });
      expect(stdout).toBe(fs.readFileSync(path.join(REPO_ROOT, 'UPGRADE_GUIDE.v2.md'), 'utf8'));
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
