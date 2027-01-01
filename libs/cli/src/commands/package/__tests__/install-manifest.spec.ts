import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { isRegistryAddonSpec, readInstallManifest } from '../install-manifest';

const validManifest = {
  name: 'demo-app',
  version: '1.0.0',
  nodeVersion: '>=22',
  bundle: 'demo-app.bundle.js',
  storage: { type: 'none', required: false },
  network: { defaultPort: 3000, supportsSocket: true },
  dependencies: { system: [], nativeAddons: ['better-sqlite3'] },
  setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN', jsonSchema: { type: 'string' }, sensitive: true }] },
  cli: { enabled: true },
};

describe('isRegistryAddonSpec', () => {
  it.each([
    'better-sqlite3',
    'better-sqlite3@^12.10.0',
    '@scope/addon',
    '@scope/addon@1.2.3',
    'sharp@latest',
    'addon@>=1.0.0 <2 || ^3',
    'addon@1.x',
    'addon@>=1 <3',
    'addon@^1 || ^2',
    'addon@1.0.0 - 2.0.0',
    'addon@>= 1.2.3',
    'addon@~1.2.3',
    'addon@<2.0.0-0',
    'addon@1.2.3-rc.1+build.5',
    'addon@v1.0.0',
    'addon@*',
    'addon@next',
    'addon@beta.1',
    'addon@canary_2024-12',
    'addon@v.next',
    'addon@~1',
    'addon@ ^1',
    '@scope/addon@beta.1',
  ])('accepts %p', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(true);
  });

  it.each([
    '--prefix=/tmp/elsewhere',
    '-g',
    'file:../addon',
    '/abs/addon',
    './addon',
    '../addon',
    '~/addon',
    'user/repo',
    'github:user/repo',
    'git+https://example.com/addon.git',
    'git@github.com:user/repo.git',
    'https://example.com/addon.tgz',
    'addon@npm:other',
    'addon@file:../other',
    'addon@github:user/repo',
    'addon@user/repo',
    'addon@http://example.com/addon',
    'addon.tgz',
    'addon@1.0.0.tgz',
    'addon.tar@1',
    'addon@',
    'addon@>=',
    'addon@>=1 <',
    'addon@^1 ||',
    'addon@foo bar',
    'addon@^1 | ^2',
    '@scope',
    '.addon',
    '',
  ])('rejects %p', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(false);
  });
});

describe('isRegistryAddonSpec: the part after @ is a registry range or tag', () => {
  it.each([
    'addon@.',
    'addon@..',
    'addon@.x',
    'addon@.bin',
    'addon@.next',
    'addon@...',
    '@scope/addon@.',
    '@scope/addon@..',
    'addon@./x',
    'addon@../x',
    'addon@~/x',
    'addon@/x',
    'addon@x/y',
    'addon@\\x',
    'addon@..\\x',
    'addon@C:',
    'addon@c:x',
    'addon@C:\\x',
    'addon@file:x',
    'addon@FILE:x',
    'addon@npm:x',
    'addon@git:x',
    'addon@gist:abc',
    'addon@x:1',
    'addon@x.tgz',
    'addon@x.TAR',
    'addon@a/b',
    'addon@git+ssh://git@example.com/acme/addon.git',
    'addon@C:x',
  ])('rejects %p, which npm reads as a path, a URL, a git repository or an alias', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(false);
  });

  it.each([
    'addon.tar-gz',
    'addon@1.0.0-a.tgz',
    'addon@1.0.0-a.tar-gz',
    'addon@^1.0.0-rc.tar',
    'addon@next.tar_gz',
    '@scope/addon@1.0.0-a.tar+gz',
    'addon@^2 || 1.0.0-a.tgz',
    'addon@1.2.3+build.tar.gz',
  ])('rejects %p, which ends like an archive file', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(false);
  });

  it.each([
    'addon@1.2.3-build.tar.1',
    '@scope/addon@1.0.0-a.tar.1',
    'addon@^1.0.0-a.tgz.2',
    'addon@1.0.0-a.tgz || ^2',
    'addon@next.tar.1',
    'addon.tar.1',
  ])('accepts %p, which npm looks up in the registry', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(true);
  });

  it.each(['addon.target', 'addon@next.target', 'addon@1.0.0-tar.1', 'addon@^2.0.0-beta.targz1', 'tar', 'tar-fs@^3'])(
    'accepts %p, where none does',
    (spec) => {
      expect(isRegistryAddonSpec(spec)).toBe(true);
    },
  );

  it.each(["addon@it's", 'addon@next!', 'addon@(next)', 'addon@a*b', 'addon@é'])(
    'rejects %p: a tag has letters, digits, "_", "-", "~" and dots',
    (spec) => {
      expect(isRegistryAddonSpec(spec)).toBe(false);
    },
  );

  it.each(['v1-lts', '1-lts', '1.2.3.4', '01.2.3', '1.2.3-', 'v1.x.y', 'x.beta', '~', '--global'])(
    'accepts %p, which npm looks up in the registry as a tag or a loose version',
    (tag) => {
      expect(isRegistryAddonSpec(`addon@${tag}`)).toBe(true);
      expect(isRegistryAddonSpec(`@scope/addon@${tag}`)).toBe(true);
    },
  );

  it.each(['node_modules', 'favicon.ico', 'Node_Modules@1', 'addon@>x.0', 'addon@1.2 >=1.x.3'])(
    'refuses %s, which names no package or range of the registry',
    (spec) => {
      expect(isRegistryAddonSpec(spec)).toBe(false);
    },
  );

  it.each(['1.x.5', 'v1.x.5', '1.X.5', 'x.1', 'x.1.2', '1.x.5-rc.1', 'x.x.1'])(
    'refuses addon@%s, a version with a number after a wildcard',
    (range) => {
      expect(isRegistryAddonSpec(`addon@${range}`)).toBe(false);
      expect(isRegistryAddonSpec(`@scope/addon@${range}`)).toBe(false);
    },
  );

  it.each(['@acme.tar/native@1.2.3', '@acme.tgz/native', '@acme.tar.gz/native@next'])(
    'accepts %s: a scope names no archive file',
    (spec) => {
      expect(isRegistryAddonSpec(spec)).toBe(true);
    },
  );

  it.each(['@acme/native.tgz', '@acme.tar/native.tar@1.2.3', '@acme.tar/native@1.2.3-a.tgz'])(
    'rejects %s, where the name or the version does',
    (spec) => {
      expect(isRegistryAddonSpec(spec)).toBe(false);
    },
  );

  it.each(['>1.x', '^1.x.x', 'x.x.x', '1.2.x', '>=1.2.3-x.1', '1.2.3-x.1 || *'])('accepts the range %s', (range) => {
    expect(isRegistryAddonSpec(`addon@${range}`)).toBe(true);
  });

  it.each(['latest', 'next', 'beta.1', 'beta', 'rc-1', 'canary_2024-12', 'v.next', 'x', 'X'])(
    'accepts the tag %p',
    (tag) => {
      expect(isRegistryAddonSpec(`addon@${tag}`)).toBe(true);
      expect(isRegistryAddonSpec(`@scope/addon@${tag}`)).toBe(true);
    },
  );

  it.each([
    '1.2.3',
    '=1.2.3',
    'v1.2.3',
    '^1.2.3',
    '~1.2.3',
    '~>1.2',
    '>=1.0.0 <2',
    '1.x',
    '1.2.X',
    '*',
    'x',
    '1.0.0 - 2.0.0',
    '^1 || ^2 || >=3 <4',
    '>= 1.2.3',
    '<2.0.0-0',
    '1.2.3-rc.1+build.5',
  ])('accepts the range %p', (range) => {
    expect(isRegistryAddonSpec(`addon@${range}`)).toBe(true);
  });
});

describe('readInstallManifest', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-manifest-spec-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(manifest: unknown): string {
    const file = path.join(dir, 'demo-app.manifest.json');
    fs.writeFileSync(file, JSON.stringify(manifest), 'utf-8');
    return file;
  }

  it('returns a manifest from frontmcp build with every field kept', async () => {
    await expect(readInstallManifest(write(validManifest))).resolves.toEqual(validManifest);
  });

  it('names each disallowed native addon spec', async () => {
    const file = write({
      ...validManifest,
      dependencies: { system: [], nativeAddons: ['better-sqlite3', '--prefix=/tmp/elsewhere', 'file:../addon'] },
    });

    await expect(readInstallManifest(file)).rejects.toThrow(
      /Invalid manifest demo-app\.manifest\.json:\n {2}- dependencies\.nativeAddons\.1: .*\n {2}- dependencies\.nativeAddons\.2: /,
    );
  });

  it.each([
    ['name', { name: 42 }],
    ['bundle', { bundle: undefined }],
    ['storage.type', { storage: { type: 'disk' } }],
    ['dependencies', { dependencies: undefined }],
    ['dependencies.nativeAddons', { dependencies: { system: [], nativeAddons: 'better-sqlite3' } }],
    ['network.defaultPort', { network: { defaultPort: '3000' } }],
    ['setup.steps', { setup: { steps: {} } }],
    ['setup.steps.0.jsonSchema', { setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN' }] } }],
    [
      'setup.steps.0.jsonSchema',
      { setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN', jsonSchema: 'string' }] } },
    ],
    [
      'setup.steps.0.jsonSchema',
      { setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN', jsonSchema: [] }] } },
    ],
  ])('rejects a manifest with a wrong %s', async (field, override) => {
    const file = write({ ...validManifest, ...override });

    await expect(readInstallManifest(file)).rejects.toThrow(new RegExp(`- ${field.replaceAll('.', '\\.')}:`));
  });

  it.each(['addon@.', 'addon@..', 'addon@.x'])('names the native addon %p as disallowed', async (spec) => {
    const file = write({ ...validManifest, dependencies: { system: [], nativeAddons: ['better-sqlite3', spec] } });

    await expect(readInstallManifest(file)).rejects.toThrow(
      /- dependencies\.nativeAddons\.1: must be a registry package/,
    );
  });

  it('rejects when the file cannot be read', async () => {
    await expect(readInstallManifest(path.join(dir, 'missing.manifest.json'))).rejects.toThrow(/ENOENT/);
  });

  it('returns a native addon whose range holds tabs or line breaks with its whitespace collapsed', async () => {
    const manifest = {
      ...validManifest,
      dependencies: { system: [], nativeAddons: ['addon@>=1.0.0\t<2', '@scope/addon@^1\n||\n^2', 'addon@ latest '] },
    };
    expect((await readInstallManifest(write(manifest))).dependencies.nativeAddons).toEqual([
      'addon@>=1.0.0 <2',
      '@scope/addon@^1 || ^2',
      'addon@latest',
    ]);
  });

  it('names a native addon whose range is not a registry range once its whitespace is collapsed', async () => {
    const nativeAddons = ['addon@github:acme/addon\t', 'addon@\tnpm:other', 'addon@1.0.0\n--global'];
    const file = write({ ...validManifest, dependencies: { system: [], nativeAddons } });
    await expect(readInstallManifest(file)).rejects.toThrow(
      /dependencies\.nativeAddons\.0[\s\S]*dependencies\.nativeAddons\.1[\s\S]*dependencies\.nativeAddons\.2/,
    );
  });

  it('accepts a setup step whose jsonSchema is an empty object', async () => {
    const manifest = {
      ...validManifest,
      setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN', jsonSchema: {} }] },
    };

    await expect(readInstallManifest(write(manifest))).resolves.toEqual(manifest);
  });
});
