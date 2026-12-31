import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as path from 'path';

import { versionMajorMinor } from 'typescript';

import { outputArgs } from '../output-args';
import { runTsc } from '../tsc';

// Inside the repository, so the project's TypeScript resolves as it does for a user's project
const REPO_TMP = path.resolve(__dirname, '../../../../../tmp');
const TYPESCRIPT = require.resolve('typescript');
const TIMEOUT = 60_000;
/** Only TypeScript 6 needs a `--rootDir`, and gets one. */
const onTypeScript6 = Number.parseInt(versionMajorMinor, 10) >= 6 ? it : it.skip;

const COMPILER_OPTIONS = {
  target: 'es2021',
  module: 'esnext',
  moduleResolution: 'bundler',
  resolveJsonModule: true,
  esModuleInterop: true,
  types: [],
};

describe('the output of a project', () => {
  let workspace: string;
  let project: string;

  const compilerArgs = () => [
    '--project',
    path.join(project, 'tsconfig.json'),
    '--outDir',
    path.join(project, 'dist'),
    '--skipLibCheck',
  ];
  const rootArgsOf = (args: string[]) => {
    const added = outputArgs(args, project);
    const index = added.indexOf('--rootDir');
    return index === -1 ? [] : added.slice(index, index + 2);
  };
  const rootArgs = () => rootArgsOf(compilerArgs());

  function write(files: Record<string, string>): void {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(project, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }

  function writeTsconfig(compilerOptions: object = {}, rest: object = {}): void {
    write({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...COMPILER_OPTIONS, ...compilerOptions },
        include: ['src', 'types'],
        ...rest,
      }),
    });
  }

  beforeEach(() => {
    mkdirSync(REPO_TMP, { recursive: true });
    workspace = mkdtempSync(path.join(REPO_TMP, 'source-root-'));
    project = path.join(workspace, 'app');
    write({
      'src/main.ts': "import { x } from './lib/x';\nexport const main = x;\n",
      'src/lib/x.ts': 'export const x = 1;\n',
    });
    writeTsconfig();
  });
  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  it(
    'compiles src/main.ts to dist/main.js for a project without rootDir',
    async () => {
      await runTsc(compilerArgs(), { cwd: project });

      expect(existsSync(path.join(project, 'dist', 'main.js'))).toBe(true);
      expect(existsSync(path.join(project, 'dist', 'lib', 'x.js'))).toBe(true);
    },
    TIMEOUT,
  );

  it.each([
    ['noEmit', { noEmit: true }],
    ['emitDeclarationOnly', { declaration: true, emitDeclarationOnly: true }],
  ])(
    'writes the compiled files of a project that sets %s',
    async (_, compilerOptions) => {
      writeTsconfig(compilerOptions);

      await runTsc(compilerArgs(), { cwd: project });

      expect(existsSync(path.join(project, 'dist', 'main.js'))).toBe(true);
    },
    TIMEOUT,
  );

  it.each([
    ['incremental', { incremental: true }],
    ['incremental with a tsBuildInfoFile', { incremental: true, tsBuildInfoFile: 'own.tsbuildinfo' }],
    ['composite', { composite: true, rootDir: 'src' }],
    ['composite with a tsBuildInfoFile', { composite: true, rootDir: 'src', tsBuildInfoFile: 'own.tsbuildinfo' }],
  ])(
    'writes all files again once the output folder is cleared: %s',
    async (_, compilerOptions) => {
      const ownBuildInfo = path.join(project, 'own.tsbuildinfo');
      write({ 'own.tsbuildinfo': 'of the project' });
      writeTsconfig(compilerOptions);
      const args = compilerArgs().map((arg) => (arg.endsWith('dist') ? path.join(arg, 'node') : arg));

      await runTsc(args, { cwd: project });
      rmSync(path.join(project, 'dist', 'node'), { recursive: true });
      await runTsc(args, { cwd: project });

      expect(existsSync(path.join(project, 'dist', 'node', 'main.js'))).toBe(true);
      expect(readdirSync(path.join(project, 'dist'))).toEqual(['node']);
      expect(readFileSync(ownBuildInfo, 'utf8')).toBe('of the project');
    },
    TIMEOUT,
  );

  it(
    'compiles imports of ./file.ts to imports of ./file.js',
    async () => {
      write({ 'src/main.ts': "import { x } from './lib/x.ts';\nexport const main = x;\n" });
      writeTsconfig({ noEmit: true, allowImportingTsExtensions: true });

      await runTsc(compilerArgs(), { cwd: project });

      expect(readFileSync(path.join(project, 'dist', 'main.js'), 'utf8')).toContain('./lib/x.js');
    },
    TIMEOUT,
  );

  it(
    'writes nothing in a call without --outDir',
    async () => {
      writeTsconfig({ noEmit: true });

      await runTsc(['--project', path.join(project, 'tsconfig.json')], { cwd: project });

      expect(readdirSync(path.join(project, 'src')).sort()).toEqual(['lib', 'main.ts']);
      expect(existsSync(path.join(project, 'dist'))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'mirrors the folder above the project when a source lies there',
    async () => {
      write({
        '../shared/y.ts': 'export const y = 2;\n',
        'src/main.ts': "import { y } from '../../shared/y';\nexport const main = y;\n",
      });

      await runTsc(compilerArgs(), { cwd: project });

      expect(existsSync(path.join(project, 'dist', 'app', 'src', 'main.js'))).toBe(true);
      expect(existsSync(path.join(project, 'dist', 'shared', 'y.js'))).toBe(true);
    },
    TIMEOUT,
  );

  onTypeScript6(
    'finds a source above the project through a path alias',
    () => {
      write({
        '../shared/y.ts': 'export const y = 2;\n',
        'src/main.ts': "import { y } from '@shared/y';\nexport const main = y;\n",
      });
      writeTsconfig({ paths: { '@shared/*': ['../shared/*'] } });

      expect(rootArgs()).toEqual(['--rootDir', workspace]);
    },
    TIMEOUT,
  );

  onTypeScript6(
    'leaves out a source above the project that only a package names',
    () => {
      write({
        '../shared/y.ts': 'export const y = 2;\n',
        'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', types: 'index.d.ts' }),
        'node_modules/pkg/index.d.ts': "export { y } from '@shared/y';\n",
        'src/main.ts': "import { y } from 'pkg';\nexport const main = y;\n",
      });
      writeTsconfig({ paths: { '@shared/*': ['../shared/*'] } });

      expect(rootArgs()).toEqual(['--rootDir', path.join(project, 'src')]);
    },
    TIMEOUT,
  );

  onTypeScript6(
    'counts an imported .json',
    () => {
      write({ 'data.json': '{}', 'src/main.ts': "import data from '../data.json';\nexport const main = data;\n" });

      expect(rootArgs()).toEqual(['--rootDir', project]);
    },
    TIMEOUT,
  );

  onTypeScript6(
    'leaves out declaration files and packages',
    () => {
      write({
        'types/globals.d.ts': 'declare const VERSION: string;\n',
        'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', types: 'index.ts' }),
        'node_modules/pkg/index.ts': 'export const pkg = VERSION;\n',
        'src/main.ts': "import { pkg } from 'pkg';\nexport const main = pkg;\n",
      });

      expect(rootArgs()).toEqual(['--rootDir', path.join(project, 'src')]);
    },
    TIMEOUT,
  );

  it('keeps a rootDir the project sets, also through extends', () => {
    writeTsconfig({ rootDir: '.' });
    expect(rootArgs()).toEqual([]);

    write({ '../base.json': JSON.stringify({ compilerOptions: { rootDir: '.' } }) });
    writeTsconfig({}, { extends: '../base.json' });
    expect(rootArgs()).toEqual([]);
  });

  it('keeps the root of a composite project, and one given on the command line', () => {
    expect(rootArgsOf([...compilerArgs(), '--rootDir', project])).toEqual([]);

    writeTsconfig({ composite: true });
    expect(rootArgs()).toEqual([]);
  });

  it.each([
    ['is older than 6', `module.exports = { ...require(${JSON.stringify(TYPESCRIPT)}), versionMajorMinor: '5.9' };`],
    ['has no compiler API', "module.exports = { versionMajorMinor: '7.0' };"],
    ['cannot be loaded', "throw new Error('not loadable');"],
  ])('adds nothing when the TypeScript of the project %s', (_, source) => {
    write({
      'node_modules/typescript/package.json': JSON.stringify({ name: 'typescript', main: 'index.js' }),
      'node_modules/typescript/index.js': source,
    });

    expect(rootArgs()).toEqual([]);
  });
});
