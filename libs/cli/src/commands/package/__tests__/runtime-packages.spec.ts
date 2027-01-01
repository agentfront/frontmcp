import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getSelfDependencyRange } from '../../../core/version';
import { OPTIONAL_RUNTIME_PEERS, resolveRuntimePackageSpecs } from '../runtime-packages';

const SDK_PACKAGE_JSON = path.resolve(__dirname, '../../../../../sdk/package.json');
const UTILS_PACKAGE_JSON = path.resolve(__dirname, '../../../../../utils/package.json');
const PROTOCOL_PACKAGE_JSON = path.resolve(__dirname, '../../../../../protocol/package.json');
const DEFAULT_SDK_SPEC = /^@frontmcp\/sdk@\d+\.\d+\.\d+/;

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

  it('lists every optional runtime peer of @frontmcp/sdk, @frontmcp/utils and @frontmcp/protocol, and the sandbox of the plugins', () => {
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
    ];
    expect([...OPTIONAL_RUNTIME_PEERS].sort()).toEqual([...optional, '@enclave-vm/core'].sort());
  });

  it('ignores an unparsable package.json', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{not json');
    expect(resolveRuntimePackageSpecs(dir).required[1]).toBe('reflect-metadata@^0.2.2');
  });

  it('anchors a relative file: target inside a local project to the project directory', () => {
    fs.mkdirSync(path.join(dir, 'vendor', 'sdk'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } }),
    );
    const resolved = resolveRuntimePackageSpecs(dir, [], { type: 'local', localRoot: dir });
    expect(resolved.required[0]).toBe(`@frontmcp/sdk@file:${path.join(dir, 'vendor', 'sdk')}`);
    expect(resolved.defaultedRanges).toEqual([]);
  });

  it('falls back to the default range for workspace:, link: and missing file: targets', () => {
    for (const range of ['workspace:*', 'link:../sdk', 'file:./missing']) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }));
      const resolved = resolveRuntimePackageSpecs(dir, [], { type: 'local', localRoot: dir });
      expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
      expect(resolved.defaultedRanges).toEqual([]);
    }
  });

  it.each([
    '1.8.3',
    '^1.8.0',
    '~1.8',
    '>=1.8.0 <2',
    '>= 1.8.0',
    '1.x',
    '*',
    '1.8.0 - 1.9.0',
    '^1 || ^2',
    'latest',
    'next',
    'beta.1',
    'v1-lts',
    '1-lts',
  ])('keeps the registry range or tag %p', (range) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }));
    const resolved = resolveRuntimePackageSpecs(dir);
    expect(resolved.required[0]).toBe(`@frontmcp/sdk@${range}`);
    expect(resolved.defaultedRanges).toEqual([]);
  });

  it.each([
    ['>=1.8.0\t<2', '>=1.8.0 <2'],
    ['>=1.8.0\n<2', '>=1.8.0 <2'],
    [' ^1.8.0\t', '^1.8.0'],
    ['^1\t||\n^2', '^1 || ^2'],
    ['1.8.0\r\n-\r\n1.9.0', '1.8.0 - 1.9.0'],
    ['\tlatest\n', 'latest'],
  ])('keeps the registry range %p with its whitespace collapsed', (declared, expected) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': declared } }));
    const resolved = resolveRuntimePackageSpecs(dir);
    expect(resolved.required[0]).toBe(`@frontmcp/sdk@${expected}`);
    expect(resolved.defaultedRanges).toEqual([]);
  });

  it.each([
    'github:acme/sdk\t',
    ' https://registry.example.com/sdk-1.0.0.tgz',
    'npm:other-package\t@1.0.0',
    '\t./vendor/sdk',
    '\n.x',
    'sdk-1.0.0.tgz\n',
    '1.0.0-a.tar-gz',
    'next.tar_gz',
    '1.0.0\n--global',
    '\t',
  ])(
    'uses the default range when the declared range %p is not a registry range once its whitespace is collapsed',
    (range) => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }));
      const resolved = resolveRuntimePackageSpecs(dir);
      expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
      expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
    },
  );

  it.each([
    'git+https://git.example.com/acme/sdk.git#v1',
    'git://git.example.com/acme/sdk.git',
    'git@git.example.com:acme/sdk.git',
    'github:acme/sdk',
    'gist:11081aaa281',
    'bitbucket:acme/sdk',
    'gitlab:acme/sdk',
    'acme/sdk',
    'https://registry.example.com/sdk-1.0.0.tgz',
    'http://127.0.0.1:4873/sdk-1.0.0.tgz',
    'npm:other-package@1.0.0',
    './vendor/sdk',
    '../sdk',
    '/opt/sdk',
    '~/sdk',
    'sdk-1.0.0.tgz',
    'foo.tgz',
    'a/b',
    'npm:x',
    'git+ssh://git@git.example.com/acme/sdk.git',
    'C:x',
    '.x',
  ])('uses the default range when the declared range %p is not a registry range', (range) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }));
    for (const type of ['npm', 'git', 'local'] as const) {
      const resolved = resolveRuntimePackageSpecs(dir, [], { type, localRoot: dir });
      expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
      expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
    }
  });

  it('uses the default range when the declared range is not a string', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@frontmcp/sdk': 1 } }));
    const resolved = resolveRuntimePackageSpecs(dir);
    expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
    expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
  });

  it('uses the default range for optional peers and native addons declared with a range that is not a registry range', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { 'better-sqlite3': 'github:acme/better-sqlite3' },
        optionalDependencies: { ioredis: 'https://registry.example.com/ioredis-5.0.0.tgz' },
      }),
    );
    const resolved = resolveRuntimePackageSpecs(dir);
    const specs = [...resolved.required, ...resolved.optional];
    expect(specs.some((spec) => spec.includes(':'))).toBe(false);
    expect(resolved.required).toContain(`better-sqlite3@${getSelfDependencyRange('better-sqlite3') ?? 'latest'}`);
    expect(resolved.optional).toEqual([`ioredis@${getSelfDependencyRange('ioredis') ?? 'latest'}`]);
    expect(resolved.defaultedRanges.sort()).toEqual(['better-sqlite3', 'ioredis']);
  });

  it.each(['npm', 'git'] as const)('uses the default range for a file: range of a project fetched from %s', (type) => {
    fs.mkdirSync(path.join(dir, 'vendor', 'sdk'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@frontmcp/sdk': 'file:./vendor/sdk' } }),
    );
    const resolved = resolveRuntimePackageSpecs(dir, [], { type });
    expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
    expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
  });

  describe('file: targets of a local project', () => {
    let outside: string;
    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-packages-outside-'));
    });
    afterEach(() => {
      fs.rmSync(outside, { recursive: true, force: true });
    });

    it('uses the default range for a target outside the project', () => {
      for (const target of [path.relative(dir, outside), outside, '.']) {
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ dependencies: { '@frontmcp/sdk': `file:${target}` } }),
        );
        const resolved = resolveRuntimePackageSpecs(dir, [], { type: 'local', localRoot: dir });
        expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
        expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
      }
    });

    (process.platform === 'win32' ? it.skip : it)(
      'uses the default range for a target whose symbolic link leads outside the project',
      () => {
        fs.symlinkSync(outside, path.join(dir, 'vendor'));
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ dependencies: { '@frontmcp/sdk': 'file:./vendor' } }),
        );
        const resolved = resolveRuntimePackageSpecs(dir, [], { type: 'local', localRoot: dir });
        expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
        expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
      },
    );
  });
  (process.platform === 'win32' ? describe.skip : describe)(
    'file: targets of a local project read from its copy',
    () => {
      let original: string;
      let copy: string;
      let outside: string;
      beforeEach(() => {
        original = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-packages-original-'));
        copy = path.join(dir, 'package');
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-packages-outside-'));
        fs.mkdirSync(path.join(original, 'vendor', 'sdk'), { recursive: true });
        fs.mkdirSync(path.join(original, 'vendor', 'sdk-real'), { recursive: true });
        fs.symlinkSync('sdk-real', path.join(original, 'vendor', 'linked'));
      });
      afterEach(() => {
        fs.rmSync(original, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      });

      /** Declares `range` for the SDK, copies the project as `frontmcp install` does, and resolves it from the copy. */
      function resolveFromCopy(range: string): ReturnType<typeof resolveRuntimePackageSpecs> {
        fs.writeFileSync(
          path.join(original, 'package.json'),
          JSON.stringify({ dependencies: { '@frontmcp/sdk': range } }),
        );
        fs.cpSync(original, copy, { recursive: true });
        return resolveRuntimePackageSpecs(copy, [], { type: 'local', localRoot: original });
      }

      it('keeps an absolute target inside the directory the user gave', () => {
        const resolved = resolveFromCopy(`file:${path.join(original, 'vendor', 'sdk')}`);
        expect(resolved.required[0]).toBe(`@frontmcp/sdk@file:${path.join(original, 'vendor', 'sdk')}`);
        expect(resolved.defaultedRanges).toEqual([]);
      });

      it('keeps a relative target whose symbolic link, made absolute by the copy, leads inside the directory the user gave', () => {
        const resolved = resolveFromCopy('file:./vendor/linked');
        expect(path.isAbsolute(fs.readlinkSync(path.join(copy, 'vendor', 'linked')))).toBe(true);
        expect(resolved.required[0]).toBe(`@frontmcp/sdk@file:${path.join(copy, 'vendor', 'linked')}`);
        expect(resolved.defaultedRanges).toEqual([]);
      });

      it('uses the default range for a target outside the directory the user gave and its copy', () => {
        for (const target of [outside, path.dirname(original)]) {
          fs.rmSync(copy, { recursive: true, force: true });
          const resolved = resolveFromCopy(`file:${target}`);
          expect(resolved.required[0]).toMatch(DEFAULT_SDK_SPEC);
          expect(resolved.defaultedRanges).toEqual(['@frontmcp/sdk']);
        }
      });
    },
  );
});
