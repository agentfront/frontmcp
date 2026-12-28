import { symlinkSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as ts from 'typescript';

import { ensureDir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { locatedModules } from '../emitted-server';

const PATHS = {
  '@app/*': ['src/*'],
  '@app/widgets/*': ['shared/widgets/*'],
  '@app/widgets/exact': ['shared/exact.ts'],
  '@app/either/*': ['shared/either/*', 'src/either/*'],
};

const SOURCES = [
  ...['src/widgets/card', 'shared/widgets/card', 'src/widgets/exact', 'shared/widgets/exact', 'shared/exact'],
  ...['src/widgets/broad', 'src/either/both', 'shared/either/both', 'src/plain'],
];

describe('locatedModules', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'emitted-server-'));
    await writeFile(
      path.join(cwd, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', module: 'esnext', moduleResolution: 'bundler', paths: PATHS } }),
    );
    for (const source of SOURCES) {
      for (const file of [path.join(cwd, `${source}.ts`), path.join(cwd, 'dist', `${source}.js`)]) {
        await ensureDir(path.dirname(file));
        await writeFile(file, 'export default 1;\n');
      }
    }
    await ensureDir(path.join(cwd, 'node_modules'));
    symlinkSync(path.dirname(require.resolve('typescript/package.json')), path.join(cwd, 'node_modules/typescript'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  /** The import of `specifier` as `locatedModules` leaves it in the compiled entry. */
  async function importInEntry(specifier: string): Promise<string | undefined> {
    const compiledEntry = path.join(cwd, 'dist/main.js');
    await writeFile(compiledEntry, `import a from '${specifier}';\nexport const file = 'x.tsx';\nexport default a;\n`);
    const outDir = path.join(cwd, 'dist');
    const modules = await locatedModules({ cwd, entryDir: cwd, emittedEntryDir: outDir, compiledEntry, outDir });
    return /from ['"]([^'"]+)['"]/.exec(modules?.get(compiledEntry) ?? '')?.[1];
  }

  /** The module TypeScript takes for `specifier` in the entry's source, as a relative path. */
  function resolvedByTypeScript(specifier: string): string | undefined {
    const options: ts.CompilerOptions = {
      baseUrl: cwd,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: PATHS,
    };
    const { resolvedModule } = ts.resolveModuleName(specifier, path.join(cwd, 'main.ts'), options, ts.sys);
    return resolvedModule && `./${path.relative(cwd, resolvedModule.resolvedFileName).replace(/\.ts$/, '')}`;
  }

  it.each([
    ['the longest prefix', '@app/widgets/card', './shared/widgets/card'],
    ['an exact alias', '@app/widgets/exact', './shared/exact'],
    ['a shorter prefix, where no longer one matches', '@app/plain', './src/plain'],
    ['the first target that exists', '@app/either/both', './shared/either/both'],
  ])('points an import through %s at the module TypeScript takes', async (_case, specifier, expected) => {
    expect(resolvedByTypeScript(specifier)).toBe(expected);
    expect((await importInEntry(specifier))?.replace(/\.js$/, '')).toBe(expected);
  });

  it('takes no module of a broader alias where the longest prefix has none', async () => {
    expect(resolvedByTypeScript('@app/widgets/broad')).toBeUndefined();
    expect(await importInEntry('@app/widgets/broad')).toBeUndefined();
  });
});
