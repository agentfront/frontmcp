import * as fs from 'fs';
import * as path from 'path';

import { COMPILED_CLI_MODULES } from '../cli-runtime/compiled-modules';

const RUNTIME = path.join(__dirname, '..', 'cli-runtime');

/** The files of the folder that a module imports for more than their types. */
function importsOf(moduleName: string): string[] {
  const source = fs.readFileSync(path.join(RUNTIME, `${moduleName}.ts`), 'utf8');
  const imports = source.matchAll(/^(import|export) (?!type )[^;]*? from '\.\/([^']+)';/gm);
  return Array.from(imports, ([, , imported]) => imported);
}

describe('COMPILED_CLI_MODULES', () => {
  it.each([...COMPILED_CLI_MODULES])('holds every file that %s imports', (moduleName) => {
    expect(COMPILED_CLI_MODULES).toEqual(expect.arrayContaining(importsOf(moduleName)));
  });

  it('sees the imports of a module', () => {
    expect(importsOf('skill-tree')).toEqual(['skill-files', 'skill-md-compose']);
  });
});
