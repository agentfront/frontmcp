import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as path from 'path';

import { runTscOnFiles } from '../tsc';

// Inside the repository, so the project's TypeScript (6.x) resolves as it does for a user's project
const REPO_TMP = path.resolve(__dirname, '../../../../../tmp');

describe('runTscOnFiles', () => {
  let project: string;
  const outDir = () => path.join(project, 'dist');
  const compile = () =>
    runTscOnFiles(
      ['src/main.ts'],
      ['--rootDir', path.join(project, 'src'), '--module', 'commonjs', '--outDir', outDir(), '--skipLibCheck'],
      { cwd: project },
    );
  const leftoverConfigs = () => readdirSync(project).filter((name) => name.startsWith('.frontmcp-build-'));

  beforeEach(() => {
    mkdirSync(REPO_TMP, { recursive: true });
    project = mkdtempSync(path.join(REPO_TMP, 'tsc-on-files-'));
    mkdirSync(path.join(project, 'src'));
    writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { removeComments: true } }));
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it('compiles a file in a folder with a tsconfig.json, which tsc refuses beside command-line files (TS5112)', async () => {
    writeFileSync(path.join(project, 'src', 'main.ts'), '// kept\nexport const answer: number = 42;\n');

    await compile();

    const emitted = readFileSync(path.join(outDir(), 'main.js'), 'utf8');
    expect(emitted).toContain('exports.answer = 42');
    expect(emitted).toContain('// kept');
    expect(leftoverConfigs()).toEqual([]);
  }, 60_000);

  it('keeps strict off, the default up to TypeScript 5', async () => {
    writeFileSync(path.join(project, 'src', 'main.ts'), 'export function echo(value) {\n  return value;\n}\n');

    await compile();

    expect(readFileSync(path.join(outDir(), 'main.js'), 'utf8')).toContain('function echo(value)');
  }, 60_000);

  it('removes its temporary config when the compiler fails', async () => {
    writeFileSync(path.join(project, 'src', 'main.ts'), 'export const answer: number = "42";\n');

    await expect(compile()).rejects.toThrow();

    expect(leftoverConfigs()).toEqual([]);
    expect(existsSync(path.join(project, 'tsconfig.json'))).toBe(true);
  }, 60_000);
});
