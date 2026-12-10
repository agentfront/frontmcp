import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  applyBumps,
  expandBraces,
  FileOverlay,
  findFrontMcpDependencies,
  findManifests,
  listSourceFiles,
  planBumps,
  readPnpmWorkspacePatterns,
} from '../project';
import { UpgradeError } from '../versions';

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

describe('upgrade project detection', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-upgrade-project-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('finds the root manifest and the workspaces npm and yarn name', () => {
    writeFiles(root, {
      'package.json': JSON.stringify({ workspaces: { packages: ['packages/*', 'apps/**', '!packages/ignored'] } }),
      'packages/api/package.json': '{}',
      'packages/ignored/package.json': '{}',
      'packages/notes/README.md': '',
      'apps/web/site/package.json': '{}',
      'apps/node_modules/dep/package.json': '{}',
    });

    const relative = findManifests(root).map((manifest) => path.relative(root, manifest));

    expect(relative).toEqual([
      'package.json',
      path.join('packages', 'api', 'package.json'),
      path.join('apps', 'web', 'site', 'package.json'),
    ]);
  });

  it('reads the packages of pnpm-workspace.yaml', () => {
    const yaml = 'packages:\n  - \'packages/*\'\n  # a comment\n  - "tools/cli"\n  - apps/*\ncatalog:\n  zod: ^4\n';
    expect(readPnpmWorkspacePatterns(yaml)).toEqual(['packages/*', 'tools/cli', 'apps/*']);
  });

  it('reads pnpm-workspace.yaml with comments after keys and items, and flow lists', () => {
    const commented = "packages: # workspace packages\n  - 'packages/*' # applications\n  - tools/cli\n";
    expect(readPnpmWorkspacePatterns(commented)).toEqual(['packages/*', 'tools/cli']);
    expect(readPnpmWorkspacePatterns("packages: ['apps/*', 'libs/**']\n")).toEqual(['apps/*', 'libs/**']);
    expect(() => readPnpmWorkspacePatterns('packages: [unclosed\n')).toThrow(UpgradeError);
  });

  it('reads an empty or comment-only pnpm-workspace.yaml as no packages', () => {
    expect(readPnpmWorkspacePatterns('')).toEqual([]);
    expect(readPnpmWorkspacePatterns('# packages come later\n')).toEqual([]);
  });

  it('expands braces in workspace patterns, inclusions and exclusions alike', () => {
    expect(expandBraces('packages/{api,web}')).toEqual(['packages/api', 'packages/web']);
    expect(expandBraces('{apps,libs}/{a,b{1,2}}')).toEqual([
      'apps/a',
      'apps/b1',
      'apps/b2',
      'libs/a',
      'libs/b1',
      'libs/b2',
    ]);
    expect(expandBraces('packages/{api}')).toEqual(['packages/{api}']);
    writeFiles(root, {
      'package.json': JSON.stringify({
        workspaces: ['packages/{api,web,admin}', '!packages/{admin,none}', 'tools/cl?'],
      }),
      'packages/api/package.json': '{}',
      'packages/web/package.json': '{}',
      'packages/admin/package.json': '{}',
      'tools/cli/package.json': '{}',
    });

    const relative = findManifests(root).map((manifest) => path.relative(root, manifest));

    expect(relative).toEqual([
      'package.json',
      path.join('packages', 'api', 'package.json'),
      path.join('packages', 'web', 'package.json'),
      path.join('tools', 'cli', 'package.json'),
    ]);
  });

  it('fails without a package.json', () => {
    expect(() => findManifests(root)).toThrow(UpgradeError);
  });

  it('finds FrontMCP packages in every dependency field, and only those', () => {
    writeFiles(root, {
      'package.json': JSON.stringify({
        dependencies: { '@frontmcp/sdk': '^1.13.2', zod: '^4.0.0', frontmcp: '1.13.2' },
        devDependencies: { '@frontmcp/testing': '~1.13.2', '@frontmcpx/other': '1.0.0' },
        peerDependencies: { '@frontmcp/auth': '^1.13.0' },
      }),
    });

    const found = findFrontMcpDependencies(findManifests(root), new FileOverlay());

    expect(found.map((dependency) => `${dependency.field}:${dependency.name}`)).toEqual([
      'dependencies:@frontmcp/sdk',
      'dependencies:frontmcp',
      'devDependencies:@frontmcp/testing',
      'peerDependencies:@frontmcp/auth',
    ]);
  });

  it('plans one target for every package, keeps each prefix and starts from the lowest version', () => {
    const manifest = path.join(root, 'package.json');
    const plan = planBumps(
      [
        { manifest, field: 'dependencies', name: '@frontmcp/sdk', spec: '^1.13.2' },
        { manifest, field: 'dependencies', name: 'frontmcp', spec: '1.13.0' },
        { manifest, field: 'devDependencies', name: '@frontmcp/testing', spec: '~1.14.0' },
        { manifest, field: 'dependencies', name: '@frontmcp/local', spec: 'workspace:*' },
      ],
      '1.14.0',
    );

    expect(plan.currentVersion).toBe('1.13.0');
    expect(plan.bumps.map((bump) => `${bump.name} ${bump.from} -> ${bump.to}`)).toEqual([
      '@frontmcp/sdk ^1.13.2 -> ^1.14.0',
      'frontmcp 1.13.0 -> 1.14.0',
    ]);
    expect(plan.skipped.map((dependency) => dependency.spec)).toEqual(['workspace:*']);
    expect(plan.newer).toEqual([]);
  });

  it('marks a package already past the target', () => {
    const plan = planBumps(
      [{ manifest: 'package.json', field: 'dependencies', name: 'frontmcp', spec: '^1.15.0' }],
      '1.14.0',
    );
    expect(plan.newer.map((dependency) => dependency.name)).toEqual(['frontmcp']);
  });

  it('writes bumps in the file indentation through the overlay only', () => {
    const original = '{\n    "dependencies": {\n        "@frontmcp/sdk": "^1.13.2"\n    }\n}\n';
    writeFiles(root, { 'package.json': original });
    const manifest = path.join(root, 'package.json');
    const overlay = new FileOverlay();

    applyBumps(
      [{ manifest, field: 'dependencies', name: '@frontmcp/sdk', spec: '^1.13.2', from: '^1.13.2', to: '^1.14.0' }],
      overlay,
    );

    expect(overlay.read(manifest)).toBe(original.replace('^1.13.2', '^1.14.0'));
    expect(fs.readFileSync(manifest, 'utf8')).toBe(original);
    overlay.flush();
    expect(fs.readFileSync(manifest, 'utf8')).toBe(original.replace('^1.13.2', '^1.14.0'));
  });

  it('lists source files outside dependencies, build output and hidden folders', () => {
    writeFiles(root, {
      'src/main.ts': '',
      'src/view.tsx': '',
      'src/types.d.ts': '',
      'test/helper.cjs': '',
      'README.md': '',
      'node_modules/dep/index.js': '',
      'dist/main.js': '',
      '.cache/x.ts': '',
    });

    const relative = listSourceFiles(root).map((file) => path.relative(root, file));

    expect(relative).toEqual([
      path.join('src', 'main.ts'),
      path.join('src', 'view.tsx'),
      path.join('test', 'helper.cjs'),
    ]);
  });
});
