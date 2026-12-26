import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkPackages,
  checkReadme,
  EXAMPLE_FILES,
  packagesOf,
  SECTIONS,
  sectionsOf,
} from './check-plugin-packages.mjs';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let root;

function write(file, value) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
}

function readme(name, sections = SECTIONS) {
  return [`# ${name}`, 'What it does.', ...sections.map((section) => `## ${section}\n\nText.`)].join('\n\n');
}

/** A package with everything the check asks for, but for what the options leave out. */
function addPackage(
  dir,
  { name = `@frontmcp/${path.basename(dir)}`, sections, checked = true, files = EXAMPLE_FILES } = {},
) {
  write(`${dir}/package.json`, { name });
  write(`${dir}/README.md`, readme(name, sections));
  write(`${dir}/tsconfig.json`, {
    files: [],
    include: [],
    references: [{ path: './tsconfig.lib.json' }, { path: './tsconfig.spec.json' }],
  });
  write(`${dir}/tsconfig.lib.json`, { compilerOptions: { outDir: './dist' }, include: ['src/**/*.ts'] });
  write(`${dir}/tsconfig.spec.json`, {
    compilerOptions: { outDir: './out-tsc/spec' },
    include: ['src/**/*.spec.ts', ...(checked ? ['examples/**/*.ts'] : [])],
  });
  write(`${dir}/src/index.ts`, 'export {};');
  for (const file of files) write(`${dir}/${file}`, 'export {};');
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'check-plugin-packages-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('the packages of this repository pass', () => {
  assert.deepEqual(checkPackages(workspaceRoot), []);
  assert.ok(packagesOf(workspaceRoot).includes('plugins/plugin-cache'));
});

test('the guide and the generator name the same sections', () => {
  const read = (file) => readFileSync(path.join(workspaceRoot, file), 'utf8');
  const guide = read('docs/contributing/plugins-and-adapters.md');
  assert.deepEqual(
    [...guide.matchAll(/^\| `## ([^`]+)`/gm)].map(([, title]) => title),
    SECTIONS,
  );
  for (const type of ['plugin', 'adapter']) {
    const template = read(`libs/nx-plugin/src/generators/lib/publishable-files/${type}/README.md__tmpl__`);
    assert.deepEqual(
      sectionsOf(template).map(({ title }) => title),
      SECTIONS,
      type,
    );
  }
});

test('checks plugins/* and, when the folder is there, adapters/*', () => {
  addPackage('plugins/plugin-a');
  write('plugins/notes/README.md', 'no package');
  assert.deepEqual(packagesOf(root), ['plugins/plugin-a']);
  assert.deepEqual(checkPackages(root), []);

  addPackage('adapters/adapter-b', { sections: ['Install', 'Usage', 'License'] });
  assert.deepEqual(packagesOf(root), ['plugins/plugin-a', 'adapters/adapter-b']);
  assert.deepEqual(checkPackages(root), [
    'adapters/adapter-b/README.md: has no "## Options"',
    'adapters/adapter-b/README.md: has no "## Several callers"',
    'adapters/adapter-b/README.md: has no "## Security"',
    'adapters/adapter-b/README.md: has no "## Limits"',
  ]);
});

test('a package without a README fails', () => {
  addPackage('plugins/plugin-a');
  rmSync(path.join(root, 'plugins/plugin-a/README.md'));
  assert.deepEqual(checkPackages(root), ['plugins/plugin-a: has no README.md']);
});

test('a README has its title, its sections in order, text under each, and no TODO', () => {
  assert.deepEqual(checkReadme(readme('a'), 'a'), { missing: [], problems: [] });
  assert.deepEqual(checkReadme(readme('b'), 'a').problems, ['does not start with "# a"']);
  assert.deepEqual(checkReadme(`${readme('a')}\n\nTODO: name the license.`, 'a').problems, ['still has a TODO']);
  assert.deepEqual(checkReadme(readme('a').replace('## Limits\n\nText.', '## Limits'), 'a').problems, [
    'has nothing under "## Limits"',
  ]);
  assert.deepEqual(checkReadme(readme('a', ['Usage', 'Install']), 'a').problems, [
    'has its sections as Usage, Install, not as Install, Usage',
  ]);
  // Other sections can come between them
  assert.deepEqual(checkReadme(readme('a', ['Install', 'Docs', ...SECTIONS.slice(1)]), 'a').problems, []);
});

test('a heading in a code block is no section', () => {
  const markdown = ['# a', '## Install', '```md', '## Usage', '```', '## License', 'MIT'].join('\n');
  assert.deepEqual(
    sectionsOf(markdown).map(({ title }) => title),
    ['Install', 'License'],
  );
  // A fence with a language does not close a block
  const inner = ['## Install', '````md', '```ts', '## Usage', '```', '````', '## License', 'MIT'];
  const same = ['## Install', '```md', '```ts', '## Usage', '```', '## License', 'MIT'];
  for (const lines of [inner, same]) {
    assert.deepEqual(
      sectionsOf(lines.join('\n')).map(({ title }) => title),
      ['Install', 'License'],
    );
  }
});

test('an HTML comment is no section, and no text of one', () => {
  const markdown = ['## Install', 'Not `<!--`.', '<!--', '## Usage', '-->', '## Limits', '<!-- later -->', '---'];
  assert.deepEqual(
    sectionsOf(markdown.join('\n')).map(({ title, text }) => [title, text.trim()]),
    [
      ['Install', 'Not `<!--`.'],
      ['Limits', '---'],
    ],
  );
  assert.deepEqual(
    checkReadme(readme('a').replace('## Limits\n\nText.', '## Limits\n\n<!-- x -->\n\n---'), 'a').problems,
    ['has nothing under "## Limits"'],
  );
});

test('a package without an example fails, and so does one that lacks a file of it', () => {
  addPackage('plugins/plugin-a', { files: [] });
  assert.deepEqual(checkPackages(root), [
    'plugins/plugin-a: has no examples/basic/app.ts',
    'plugins/plugin-a: has no examples/basic/server.ts',
    'plugins/plugin-a: has no examples/basic/app.spec.ts',
  ]);

  addPackage('plugins/plugin-a', { files: ['examples/basic/app.ts', 'examples/basic/server.ts'] });
  assert.deepEqual(checkPackages(root), ['plugins/plugin-a: has no examples/basic/app.spec.ts']);
});

test('every file of an example is type checked', () => {
  addPackage('plugins/plugin-a');
  write('plugins/plugin-a/examples/basic/api.ts', 'export {};');
  assert.deepEqual(checkPackages(root), []);

  addPackage('adapters/adapter-b', { checked: false });
  assert.deepEqual(
    checkPackages(root),
    [...EXAMPLE_FILES]
      .sort()
      .map(
        (file) =>
          `adapters/adapter-b/${file}: is not type checked, write it in TypeScript with the tsconfig files of plugins/plugin-cache`,
      ),
  );

  write('plugins/plugin-a/examples/basic/server.mjs', 'export {};');
  assert.match(checkPackages(root)[0], /^plugins\/plugin-a\/examples\/basic\/server\.mjs: is not type checked/);
});

test('an example is not checked when its project has no typecheck target', () => {
  addPackage('plugins/plugin-a');
  write('plugins/plugin-a/tsconfig.json', {
    files: [],
    include: [],
    references: [{ path: './tsconfig.spec.json' }],
    nx: { addTypecheckTarget: false },
  });
  assert.equal(checkPackages(root).length, EXAMPLE_FILES.length);
});
