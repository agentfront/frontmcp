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
    'addon@1.2.3.4',
    'addon@01.2.3',
    'addon@1.2.3-',
    'addon@v1.x.y',
    'addon@^1 | ^2',
    '@scope',
    '.addon',
    '',
  ])('rejects %p', (spec) => {
    expect(isRegistryAddonSpec(spec)).toBe(false);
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

  it('returns a manifest from frontmcp build with every field kept', () => {
    expect(readInstallManifest(write(validManifest))).toEqual(validManifest);
  });

  it('names each disallowed native addon spec', () => {
    const file = write({
      ...validManifest,
      dependencies: { system: [], nativeAddons: ['better-sqlite3', '--prefix=/tmp/elsewhere', 'file:../addon'] },
    });

    expect(() => readInstallManifest(file)).toThrow(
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
  ])('rejects a manifest with a wrong %s', (field, override) => {
    const file = write({ ...validManifest, ...override });

    expect(() => readInstallManifest(file)).toThrow(new RegExp(`- ${field.replaceAll('.', '\\.')}:`));
  });

  it('accepts a setup step whose jsonSchema is an empty object', () => {
    const manifest = {
      ...validManifest,
      setup: { steps: [{ id: 'token', prompt: 'Token', env: 'TOKEN', jsonSchema: {} }] },
    };

    expect(readInstallManifest(write(manifest))).toEqual(manifest);
  });
});
