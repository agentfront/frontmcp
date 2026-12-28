import * as ts from 'typescript';

import { writeModuleLocation } from '../module-locations';

const MODULE = '/frontmcp-project/src/my tools/report.tool.js';
const located = (code: string, emittedPathOf?: (specifier: string) => string | undefined) =>
  writeModuleLocation(ts, code, MODULE, emittedPathOf);

describe('writeModuleLocation', () => {
  it.each([
    ['import.meta.url', '"file:///frontmcp-project/src/my%20tools/report.tool.js"'],
    ['import.meta.dirname', '"/frontmcp-project/src/my tools"'],
    ['import.meta.filename', '"/frontmcp-project/src/my tools/report.tool.js"'],
    ['__dirname', '"/frontmcp-project/src/my tools"'],
    ['__filename', '"/frontmcp-project/src/my tools/report.tool.js"'],
  ])('writes the value of %s in', (expression, value) => {
    expect(located(`export const here = ${expression};\n`)).toBe(`export const here = ${value};\n`);
    expect(located(`use({ __dirname });\n`)).toBe(`use({ __dirname: "/frontmcp-project/src/my tools" });\n`);
  });

  it.each([
    ['a name the module declares', `const __dirname = '/mine';\nexport const here = __dirname;\n`],
    ['a property of that name', `export const here = settings.__dirname;\n`],
    ['a string or a comment', `// import.meta.url\nexport const text = 'import.meta.url __dirname';\n`],
    ['another field of import.meta', `export const main = import.meta.main;\n`],
    ['a module that reads nothing of its location', `export const total = 1;\n`],
  ])('leaves %s as it is', (_case, code) => {
    expect(located(code)).toBe(code);
  });

  it('points an import through a path alias at the compiled module', () => {
    const code = [
      `import { a } from '@app/a';`,
      `export * from '@app/b';`,
      `const c = await import('@app/c');`,
      `import { z } from 'zod';`,
      ``,
    ].join('\n');
    const emittedPathOf = (specifier: string) =>
      specifier.startsWith('@app/') ? `../${specifier.slice('@app/'.length)}` : undefined;

    expect(located(code, emittedPathOf)).toBe(
      [
        `import { a } from "../a";`,
        `export * from "../b";`,
        `const c = await import("../c");`,
        `import { z } from 'zod';`,
        ``,
      ].join('\n'),
    );
  });
});
