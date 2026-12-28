import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { loadBreakingChanges } from '../breaking-changes';
import { runUpgrade, type UpgradeServices } from '../upgrade';
import { UpgradeError } from '../versions';

const ROOT_MANIFEST = {
  name: 'sample-app',
  workspaces: ['packages/*'],
  dependencies: { '@frontmcp/sdk': '^1.13.2', '@frontmcp/storage-sqlite': '^1.13.2', zod: '^4.0.0' },
  devDependencies: { frontmcp: '1.13.2', '@frontmcp/testing': '^1.13.2' },
};

const FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify(ROOT_MANIFEST, null, 2) + '\n',
  'yarn.lock': '',
  'packages/tools/package.json':
    JSON.stringify({ name: 'tools', dependencies: { '@frontmcp/sdk': '~1.13.2' } }, null, 2) + '\n',
  'src/db.ts': "import Database from 'better-sqlite3';\nexport const db = new Database(':memory:');\n",
  'test/auth.spec.ts':
    "import { MockOAuthServer } from '@frontmcp/testing';\nconst oauth = new MockOAuthServer(factory);\n",
  'test/double.ts':
    "import type { DirectMcpServer } from '@frontmcp/sdk';\nconst double: DirectMcpServer = { ready };\n",
  'src/unrelated.ts': 'export const answer = 42;\n',
};

/** Code the 2.0 automatic fixes rewrite: BC2-043 (`servingMode: 'hybrid'`), BC2-044 (an un-namespaced `App.esm()`), BC2-052. */
const TWO_FIXTURE: Record<string, string> = {
  'src/widget.ts': "export const ui = { template: '<p></p>', servingMode: 'hybrid' };\n",
  'src/apps.ts': "import { App } from '@frontmcp/sdk';\nexport const statusTools = App.esm('@acme/status-tools@^1');\n",
  'src/redis.ts':
    "export const redis = { provider: 'vercel-kv', url: process.env.KV_URL, token: process.env.KV_TOKEN };\n",
};

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

/** Moves every FrontMCP package of the fixture from `from` to `to`, keeping its `^`, `~` or exact spec. */
function moveFrontMcp(root: string, from: string, to: string): void {
  for (const manifest of ['package.json', 'packages/tools/package.json']) {
    const file = path.join(root, manifest);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split(from).join(to));
  }
}

function createProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-upgrade-'));
  for (const [file, text] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

function readFiles(root: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(files).map((file) => [file, fs.readFileSync(path.join(root, file), 'utf8')]));
}

function readProject(root: string): Record<string, string> {
  return readFiles(root, FIXTURE);
}

function services(overrides: Partial<UpgradeServices> = {}) {
  const lines: string[] = [];
  const install = jest.fn(async () => undefined);
  const lookupVersion = jest.fn(async () => '1.14.0');
  const value: UpgradeServices = {
    lookupVersion,
    install,
    log: (line) => lines.push(line),
    catalog: loadBreakingChanges(),
    cliVersion: '1.15.0',
    ...overrides,
  };
  return { value, lines, install, lookupVersion };
}

describe('frontmcp upgrade', () => {
  let root: string;

  beforeEach(() => {
    root = createProject();
    process.env['NO_COLOR'] = '1';
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env['NO_COLOR'];
  });

  it('prints the plan of a dry run and changes nothing', async () => {
    const { value, lines, install, lookupVersion } = services();

    const result = await runUpgrade({ cwd: root, dryRun: true }, value);

    expect(lookupVersion).toHaveBeenCalledWith('frontmcp', 'latest');
    expect(result.fromVersion).toBe('1.13.2');
    expect(result.toVersion).toBe('1.14.0');
    expect(result.packageManager).toBe('yarn');
    expect(result.plan.bumps.map((bump) => `${path.relative(root, bump.manifest)} ${bump.name} ${bump.to}`)).toEqual([
      'package.json @frontmcp/sdk ^1.14.0',
      'package.json @frontmcp/storage-sqlite ^1.14.0',
      'package.json frontmcp 1.14.0',
      'package.json @frontmcp/testing ^1.14.0',
      `${path.join('packages', 'tools', 'package.json')} @frontmcp/sdk ~1.14.0`,
    ]);
    expect(
      result.autoFixes.map((applied) => [
        applied.entry.id,
        applied.changedFiles.map((file) => path.relative(root, file)),
      ]),
    ).toEqual([
      ['BC-059', [path.join('test', 'auth.spec.ts')]],
      ['BC-060', ['package.json']],
      ['BC-061', [path.join('test', 'double.ts')]],
    ]);
    expect(result.manualEntries.map((entry) => entry.id)).not.toContain('BC-061');
    expect(result.manualEntries).toHaveLength(24);
    expect(readProject(root)).toEqual(FIXTURE);
    expect(install).not.toHaveBeenCalled();

    const output = lines.join('\n');
    expect(output).toContain('FrontMCP 1.13.2 -> 1.14.0 (yarn)  dry run: nothing is changed');
    expect(output).toContain('BC-061 direct-mcp-server-scope: 1 file');
    expect(output).toContain('Would apply 3 automatic fixes:');
    expect(output).toContain('24 changes to read by hand:');
    expect(output).toContain('BREAKING_CHANGES.v1.md#bc-058-114-baselayout-styles-inline');
    expect(output).toContain('Would write 4 files and run `yarn install`.');
  });

  it('counts and lists only the automatic fixes that change a file', async () => {
    fs.writeFileSync(path.join(root, 'test', 'double.ts'), FIXTURE['src/unrelated.ts']);
    const { value, lines } = services();

    const result = await runUpgrade({ cwd: root, dryRun: true }, value);

    expect(result.manualEntries.map((entry) => entry.id)).toContain('BC-061');
    expect(result.manualEntries).toHaveLength(25);
    const output = lines.join('\n');
    expect(output).toContain('Would apply 2 automatic fixes:');
    expect(output).toContain('25 changes to read by hand:');
    expect(output).toContain('BC-059 mock-oauth-server-lenient: 1 file');
    expect(output).not.toContain('direct-mcp-server-scope');
  });

  it('says so when no automatic fix changes a file', async () => {
    for (const file of ['src/db.ts', 'test/auth.spec.ts', 'test/double.ts']) {
      fs.writeFileSync(path.join(root, file), FIXTURE['src/unrelated.ts']);
    }
    const { value, lines } = services();

    await runUpgrade({ cwd: root, to: '1.14.0', dryRun: true }, value);

    const output = lines.join('\n');
    expect(output).toContain('No automatic fix changed any file.');
    expect(output).not.toContain('automatic fixes:');
  });

  it('writes the bumps and automatic fixes, then installs with the project package manager', async () => {
    const { value, install } = services();

    await runUpgrade({ cwd: root, to: '1.14.0' }, value);

    const after = readProject(root);
    expect(JSON.parse(after['package.json'])).toEqual({
      ...ROOT_MANIFEST,
      dependencies: {
        ...ROOT_MANIFEST.dependencies,
        '@frontmcp/sdk': '^1.14.0',
        '@frontmcp/storage-sqlite': '^1.14.0',
        'better-sqlite3': '^12.6.2',
      },
      devDependencies: { frontmcp: '1.14.0', '@frontmcp/testing': '^1.14.0' },
    });
    expect(after['test/auth.spec.ts']).toContain(
      "new MockOAuthServer(factory, { pkce: 'lenient', resourceIndicators: false })",
    );
    expect(after['test/double.ts']).toContain("{ ready, scope: {} as unknown as DirectMcpServer['scope'] }");
    expect(after['src/unrelated.ts']).toBe(FIXTURE['src/unrelated.ts']);
    expect(install).toHaveBeenCalledWith('yarn', root);
  });

  it('does nothing when every package is at the target', async () => {
    const { value, lines, install } = services();

    const result = await runUpgrade({ cwd: root, to: '1.13.2' }, value);

    expect(result.plan.bumps).toEqual([]);
    expect(lines).toEqual(['Every FrontMCP package is already at 1.13.2; nothing to upgrade.']);
    expect(install).not.toHaveBeenCalled();
  });

  it('refuses to downgrade, and a project without FrontMCP packages', async () => {
    await expect(runUpgrade({ cwd: root, to: '1.12.0' }, services().value)).rejects.toThrow('does not downgrade');

    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { zod: '^4.0.0' } }));
    fs.rmSync(path.join(root, 'packages'), { recursive: true });
    await expect(runUpgrade({ cwd: root }, services().value)).rejects.toThrow(UpgradeError);
  });

  it('turns a failed install into an error that says what was already written', async () => {
    const { value } = services({ install: jest.fn(async () => Promise.reject(new Error('yarn exited with code 1'))) });

    await expect(runUpgrade({ cwd: root, to: '1.14.0' }, value)).rejects.toThrow('run `yarn install` again');
    expect(JSON.parse(readProject(root)['package.json']).dependencies['@frontmcp/sdk']).toBe('^1.14.0');
  });

  it('names the peers it left as they are when the install then fails', async () => {
    const manifest = { ...ROOT_MANIFEST, dependencies: { ...ROOT_MANIFEST.dependencies, ioredis: '5.x' } };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    const { value } = services({
      cliVersion: '2.0.0',
      install: jest.fn(async () => Promise.reject(new Error('yarn exited with code 1'))),
    });

    const failure = runUpgrade({ cwd: root, to: '2.0.0' }, value);

    await expect(failure).rejects.toThrow(
      'raise these peers, left as they are, to the range Phase 2 of `frontmcp upgrade --guide` gives each, then run ' +
        '`yarn install` again:\n  package.json  ioredis 5.x  (BC2-195)',
    );
    expect(JSON.parse(readProject(root)['package.json']).dependencies.ioredis).toBe('5.x');
  });

  it('changes nothing when the CLI is older than the target, and prints the command for the target CLI', async () => {
    const { value, lines, install } = services({ cliVersion: '1.14.0', lookupVersion: async () => '1.16.0' });

    await expect(runUpgrade({ cwd: root }, value)).rejects.toThrow('\n  npx frontmcp@1.16.0 upgrade --to 1.16.0');
    await expect(runUpgrade({ cwd: root, dryRun: true }, value)).rejects.toThrow(
      'npx frontmcp@1.16.0 upgrade --to 1.16.0 --dry-run',
    );
    expect(readProject(root)).toEqual(FIXTURE);
    expect(lines).toEqual([]);
    expect(install).not.toHaveBeenCalled();
  });

  it('applies the 1.x fixes a 1.x project crosses, then the 2.0 ones, when it moves to 2.0', async () => {
    writeFiles(root, TWO_FIXTURE);
    const { value, lines, install } = services({ cliVersion: '2.0.0' });

    const result = await runUpgrade({ cwd: root, to: '2.0.0' }, value);

    expect(
      result.autoFixes.map((applied) => [
        `${applied.entry.id} ${applied.id}`,
        applied.changedFiles.map((file) => path.relative(root, file)),
      ]),
    ).toEqual([
      ['BC-059 mock-oauth-server-lenient', [path.join('test', 'auth.spec.ts')]],
      ['BC-060 better-sqlite3-dependency', ['package.json']],
      ['BC-061 direct-mcp-server-scope', [path.join('test', 'double.ts')]],
      ['BC2-043 serving-mode-hybrid', [path.join('src', 'widget.ts')]],
      ['BC2-044 esm-app-namespace', [path.join('src', 'apps.ts')]],
      ['BC2-052 vercel-kv-to-upstash', [path.join('src', 'redis.ts')]],
      ['BC2-053 removed-session-options', []],
      ['BC2-055 orchestrated-auth-aliases', []],
      ['BC2-056 plugin-tool-names', []],
      ['BC2-157 reopen-ended-sessions', []],
      ['BC2-180 provider-scope-context', []],
      ['BC2-181 tool-hide-from-discovery', []],
      ['BC2-182 availability-platform-os', []],
      ['BC2-184 codecall-max-steps', []],
    ]);
    const after = { ...readProject(root), ...readFiles(root, TWO_FIXTURE) };
    expect(after['src/widget.ts']).toBe("export const ui = { template: '<p></p>', servingMode: 'static' };\n");
    expect(after['src/apps.ts']).toContain("App.esm('@acme/status-tools@^1', { namespace: '@acme/status-tools' })");
    expect(after['src/redis.ts']).toBe(
      "export const redis = { provider: 'upstash', url: process.env.KV_URL, token: process.env.KV_TOKEN };\n",
    );
    expect(after['test/auth.spec.ts']).toContain("{ pkce: 'lenient', resourceIndicators: false }");
    expect(JSON.parse(after['package.json']).dependencies['@frontmcp/sdk']).toBe('^2.0.0');
    expect(install).toHaveBeenCalledWith('yarn', root);

    const manualIds = result.manualEntries.map((entry) => entry.id);
    expect(manualIds).toContain('BC-058');
    expect(manualIds).toContain('BC2-001');
    expect(manualIds.findIndex((id) => id.startsWith('BC2-'))).toBeGreaterThan(manualIds.lastIndexOf('BC-100'));
    const output = lines.join('\n');
    expect(output).toContain('FrontMCP 1.13.2 -> 2.0.0 (yarn)');
    expect(output).toContain('Applied 6 automatic fixes:');
    expect(output).toContain('BREAKING_CHANGES.v1.md#bc-058-114-baselayout-styles-inline');
    expect(output).toContain('BREAKING_CHANGES.v2.md#bc2-001-');
    expect(output).not.toMatch(/BREAKING_CHANGES\.v1\.md#bc2-/);
  });

  it('raises the peers the 2.0 entries take that a package.json lists, in the same edit, and adds none', async () => {
    const manifest = {
      ...ROOT_MANIFEST,
      dependencies: { ...ROOT_MANIFEST.dependencies, ioredis: '^5.4.0', '@enclave-vm/core': '2.16.0' },
      devDependencies: { ...ROOT_MANIFEST.devDependencies, undici: '~7.30.0' },
      optionalDependencies: { '@enclave-vm/ast': '^2.22.0', '@enclave-vm/browser': '2.x' },
    };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    const { value, lines, install } = services({ cliVersion: '2.0.0' });

    const result = await runUpgrade({ cwd: root, to: '2.0.0' }, value);

    expect(result.peers.bumps.map((bump) => `${bump.field} ${bump.name} ${bump.from} -> ${bump.to}`)).toEqual([
      'dependencies zod ^4.0.0 -> ^4.6.1',
      'dependencies ioredis ^5.4.0 -> ^6.2.0',
      'dependencies @enclave-vm/core 2.16.0 -> 2.21.10',
      'devDependencies undici ~7.30.0 -> ~8.14.1',
    ]);
    const after = JSON.parse(readProject(root)['package.json']);
    expect(after.dependencies).toEqual({
      ...manifest.dependencies,
      '@frontmcp/sdk': '^2.0.0',
      '@frontmcp/storage-sqlite': '^2.0.0',
      'better-sqlite3': '^12.6.2',
      zod: '^4.6.1',
      ioredis: '^6.2.0',
      '@enclave-vm/core': '2.21.10',
    });
    expect(after.devDependencies).toEqual({ frontmcp: '2.0.0', '@frontmcp/testing': '^2.0.0', undici: '~8.14.1' });
    expect(after.optionalDependencies).toEqual(manifest.optionalDependencies);
    expect(JSON.parse(readProject(root)['packages/tools/package.json'])).toEqual({
      name: 'tools',
      dependencies: { '@frontmcp/sdk': '~2.0.0' },
    });
    expect(install).toHaveBeenCalledTimes(1);
    const output = lines.join('\n');
    expect(output).toContain('Peers raised to the range 2.0.0 takes (4)');
    expect(output).toContain('package.json  zod ^4.0.0 -> ^4.6.1  (BC2-356)');
    expect(output).toContain('package.json  ioredis ^5.4.0 -> ^6.2.0  (BC2-195)');
    expect(output).toContain('package.json  @enclave-vm/core 2.16.0 -> 2.21.10  (BC2-173, BC2-196)');
    expect(output).toContain('left as is: package.json  @enclave-vm/browser 2.x  (BC2-173)');
  });

  it.each([
    ['ioredis', '5.11.1', '6.2.0'],
    ['ioredis', '~5.11.1', '~6.2.0'],
    ['ioredis', '6.1.1', '6.2.0'],
    ['ioredis', '~6.1.1', '~6.2.0'],
    ['zod', '4.6.0', '4.6.1'],
    ['zod', '~4.5.0', '~4.6.1'],
  ])('raises %s pinned at %s to %s, which the 2.0 packages accept', async (name, from, to) => {
    const manifest = { ...ROOT_MANIFEST, dependencies: { ...ROOT_MANIFEST.dependencies, [name]: from } };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

    const result = await runUpgrade({ cwd: root, to: '2.0.0' }, services({ cliVersion: '2.0.0' }).value);

    expect(result.peers.bumps.map((bump) => `${bump.name} ${bump.from} -> ${bump.to}`)).toContain(
      `${name} ${from} -> ${to}`,
    );
    expect(JSON.parse(readProject(root)['package.json']).dependencies[name]).toBe(to);
  });

  it('runs only the 2.0 fixes for a project on a 2.0.0 pre-release, and none for one on 2.0.0', async () => {
    writeFiles(root, TWO_FIXTURE);
    moveFrontMcp(root, '1.13.2', '2.0.0-rc.1');
    const fromPreRelease = services({ cliVersion: '2.0.0' });

    const result = await runUpgrade({ cwd: root, to: '2.0.0', dryRun: true }, fromPreRelease.value);

    expect(result.fromVersion).toBe('2.0.0-rc.1');
    expect(result.autoFixes.map((applied) => [applied.entry.id, applied.changedFiles.length])).toEqual([
      ['BC2-043', 1],
      ['BC2-044', 1],
      ['BC2-052', 1],
      ['BC2-053', 0],
      ['BC2-055', 0],
      ['BC2-056', 0],
      ['BC2-157', 0],
      ['BC2-180', 0],
      ['BC2-181', 0],
      ['BC2-182', 0],
      ['BC2-184', 0],
    ]);
    expect(result.manualEntries.every((entry) => entry.id.startsWith('BC2-'))).toBe(true);
    expect(fromPreRelease.lines.join('\n')).not.toContain('BREAKING_CHANGES.v1.md');

    moveFrontMcp(root, '2.0.0-rc.1', '2.0.0');
    const fromTwo = services({ cliVersion: '2.1.0' });

    const later = await runUpgrade({ cwd: root, to: '2.1.0' }, fromTwo.value);

    expect(later.fromVersion).toBe('2.0.0');
    expect(later.autoFixes).toEqual([]);
    expect(later.manualEntries).toEqual([]);
    expect(later.changedFiles.map((file) => path.relative(root, file)).sort()).toEqual([
      'package.json',
      path.join('packages', 'tools', 'package.json'),
    ]);
    expect(readFiles(root, TWO_FIXTURE)).toEqual(TWO_FIXTURE);
    expect(readProject(root)['test/auth.spec.ts']).toBe(FIXTURE['test/auth.spec.ts']);
  });

  it('lists the packages it leaves as they are when nothing else moves', async () => {
    const manifest = { dependencies: { '@frontmcp/sdk': '1.14.0', '@frontmcp/testing': '>=1.13.0' } };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
    const { value, lines } = services();

    await runUpgrade({ cwd: root, to: '1.14.0' }, value);

    expect(lines).toEqual([
      'Every FrontMCP package with a version to move is already at 1.14.0.',
      '  left as is: package.json  @frontmcp/testing >=1.13.0',
    ]);
  });
});
