import { readFileSync } from 'fs';
import { join } from 'path';

const EXEC_FOLDER = join(__dirname, '..');

/** What a module loads from its own folder, without its type imports. */
function siblingsOf(module: string): string[] {
  const source = readFileSync(join(EXEC_FOLDER, 'cli-runtime', module.replace(/\.js$/, '.ts')), 'utf8');
  const imports = source.matchAll(/^(?:import|export) (?!type )[^;]*?from '\.\/([^']+)';/gm);
  return Array.from(imports, ([, name]) => `${name}.js`);
}

describe('the compiled modules beside the entry of a built CLI', () => {
  it('include every module that one of them loads', () => {
    const [, list] = /const compiledModules = \[([^\]]+)\]/.exec(readFileSync(join(EXEC_FOLDER, 'index.ts'), 'utf8')) ?? [];
    const modules = Array.from((list ?? '').matchAll(/'([^']+)'/g), ([, name]) => name);

    expect(siblingsOf('skill-tree.js')).toContain('skill-md-compose.js');
    expect(modules.flatMap(siblingsOf).filter((sibling) => !modules.includes(sibling))).toEqual([]);
  });
});
