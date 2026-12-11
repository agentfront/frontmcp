import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { OPTIONAL_RUNTIME_PEERS, resolveRuntimePackageSpecs } from '../runtime-packages';

const SDK_PACKAGE_JSON = path.resolve(__dirname, '../../../../../sdk/package.json');
const UTILS_PACKAGE_JSON = path.resolve(__dirname, '../../../../../utils/package.json');
const PROTOCOL_PACKAGE_JSON = path.resolve(__dirname, '../../../../../protocol/package.json');

describe('resolveRuntimePackageSpecs', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-packages-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to the CLI version and its own dependency ranges without a package.json', () => {
    const { required: specs, optional } = resolveRuntimePackageSpecs(dir);
    expect(optional).toEqual([]);
    // #729 — tslib is declared by the packages that need it, so it is not added
    expect(specs).toEqual([expect.stringMatching(/^@frontmcp\/sdk@\d+\.\d+\.\d+/), 'reflect-metadata@^0.2.2']);
  });

  it('prefers the ranges declared in dependencies', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { '@frontmcp/sdk': '1.8.3', 'reflect-metadata': '^0.2.0', vectoriadb: '2.3.2', tslib: '2.8.1' },
      }),
    );
    // vectoriadb is an optional peer of the SDK since 2.0 (#1646), so a declared one is installed
    expect(resolveRuntimePackageSpecs(dir).required).toEqual([
      '@frontmcp/sdk@1.8.3',
      'reflect-metadata@^0.2.0',
      'vectoriadb@2.3.2',
    ]);
  });

  it('reads devDependencies and peerDependencies too', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        devDependencies: { '@frontmcp/sdk': '~1.8.0' },
        peerDependencies: { 'reflect-metadata': '0.2.2' },
      }),
    );
    expect(resolveRuntimePackageSpecs(dir).required.slice(0, 2)).toEqual([
      '@frontmcp/sdk@~1.8.0',
      'reflect-metadata@0.2.2',
    ]);
  });

  it('adds the optional SDK peers the project declares, and only those', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { '@frontmcp/storage-sqlite': '1.8.7', '@frontmcp/observability': 'file:./missing', lodash: '4' },
      }),
    );
    const specs = resolveRuntimePackageSpecs(dir).required;
    expect(specs).toContain('@frontmcp/storage-sqlite@1.8.7');
    expect(specs.find((spec) => spec.startsWith('@frontmcp/observability@'))).toMatch(
      /^@frontmcp\/observability@\d+\.\d+\.\d+/,
    );
    expect(specs.some((spec) => spec.startsWith('lodash@'))).toBe(false);
    expect(specs).toHaveLength(4);
  });

  it('keeps an SDK peer declared in optionalDependencies optional', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ optionalDependencies: { '@frontmcp/storage-sqlite': '^1.8.7' } }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir);
    expect(optional).toEqual(['@frontmcp/storage-sqlite@^1.8.7']);
    expect(required.some((spec) => spec.startsWith('@frontmcp/storage-sqlite@'))).toBe(false);
  });

  it('prefers optionalDependencies over dependencies for the same name, as npm does', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { '@frontmcp/storage-sqlite': '1.8.0' },
        optionalDependencies: { '@frontmcp/storage-sqlite': '1.8.7' },
      }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir);
    expect(optional).toEqual(['@frontmcp/storage-sqlite@1.8.7']);
    expect([...required, ...optional].some((spec) => spec.endsWith('@1.8.0'))).toBe(false);
  });

  it('adds better-sqlite3 when the project depends on it, so the app keeps the native SQLite driver', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@frontmcp/storage-sqlite': '1.14.0', 'better-sqlite3': '^12.10.0' } }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir);
    expect(required).toEqual(expect.arrayContaining(['@frontmcp/storage-sqlite@1.14.0', 'better-sqlite3@^12.10.0']));
    expect(optional).toEqual([]);
  });

  it('keeps better-sqlite3 declared in optionalDependencies optional', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ optionalDependencies: { 'better-sqlite3': '^12.10.0' } }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir);
    expect(optional).toEqual(['better-sqlite3@^12.10.0']);
    expect(required.some((spec) => spec.startsWith('better-sqlite3@'))).toBe(false);
  });

  it('leaves better-sqlite3 out when the project does not depend on it, so the stores run on node:sqlite', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { '@frontmcp/storage-sqlite': '1.14.0' },
        devDependencies: { 'better-sqlite3': '^12.10.0' },
        peerDependencies: { 'better-sqlite3': '^12.10.0' },
      }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir);
    expect([...required, ...optional].some((spec) => spec.startsWith('better-sqlite3@'))).toBe(false);
  });

  it("leaves a declared better-sqlite3 to the build's nativeAddons, which install it as listed", () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { 'better-sqlite3': '^12.10.0' },
        optionalDependencies: { '@frontmcp/storage-sqlite': '1.14.0' },
      }),
    );
    const { required, optional } = resolveRuntimePackageSpecs(dir, ['better-sqlite3']);
    expect([...required, ...optional].some((spec) => spec.startsWith('better-sqlite3@'))).toBe(false);
    expect(optional).toEqual(['@frontmcp/storage-sqlite@1.14.0']);
  });

  it('lists every optional runtime peer of @frontmcp/sdk, @frontmcp/utils and @frontmcp/protocol', () => {
    const optionalPeersOf = (packageJsonPath: string): string[] => {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as {
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      return Object.entries(pkg.peerDependenciesMeta ?? {})
        .filter(([name, meta]) => meta.optional && !name.startsWith('@types/'))
        .map(([name]) => name);
    };
    const optional = [
      ...new Set(
        [SDK_PACKAGE_JSON, UTILS_PACKAGE_JSON, PROTOCOL_PACKAGE_JSON].flatMap((packageJson) =>
          optionalPeersOf(packageJson),
        ),
      ),
    ].sort();
    expect([...OPTIONAL_RUNTIME_PEERS].sort()).toEqual(optional);
  });

  it('ignores an unparsable package.json', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{not json');
    expect(resolveRuntimePackageSpecs(dir).required[1]).toBe('reflect-metadata@^0.2.2');
  });

  it('anchors a relative file: target to the project directory', () => {
    fs.mkdirSync(path.join(dir, 'vendor', 'sdk'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } }),
    );
    expect(resolveRuntimePackageSpecs(dir).required[0]).toBe(`@frontmcp/sdk@file:${path.join(dir, 'vendor', 'sdk')}`);
  });

  it('falls back to the default range for workspace:, link: and missing file: targets', () => {
    for (const range of ['workspace:*', 'link:../sdk', 'file:./missing']) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }));
      expect(resolveRuntimePackageSpecs(dir).required[0]).toMatch(/^@frontmcp\/sdk@\d+\.\d+\.\d+/);
    }
  });

  it('keeps git and remote specs unchanged', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@frontmcp/sdk': 'git+https://github.com/acme/sdk.git#v1' } }),
    );
    expect(resolveRuntimePackageSpecs(dir).required[0]).toBe('@frontmcp/sdk@git+https://github.com/acme/sdk.git#v1');
  });
});
