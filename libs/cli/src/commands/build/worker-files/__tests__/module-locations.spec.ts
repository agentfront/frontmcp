import { posix, win32 } from 'path';
import { fileURLToPath } from 'url';

import * as ts from 'typescript';

import { writeModuleLocation } from '../module-locations';
import { bundledPathOf } from '../project-files';

const MODULE = '/frontmcp-project/src/my tools/report.tool.js';
const located = (code: string, emittedPathOf?: (specifier: string) => string | undefined) =>
  writeModuleLocation(ts, code, MODULE, { emittedPathOf });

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

  it('writes the location into import.meta where the module reads it as a whole', () => {
    const code = `const { url, dirname: folder } = import.meta;\nexport const here = [url, folder, import.meta.main];\n`;

    expect(located(code)).toBe(
      `const { url, dirname: folder } = ({ ...import.meta, ...{"url":"file:///frontmcp-project/src/my%20tools/report.tool.js",` +
        `"dirname":"/frontmcp-project/src/my tools","filename":"/frontmcp-project/src/my tools/report.tool.js"} });\n` +
        `export const here = [url, folder, import.meta.main];\n`,
    );
  });

  it('writes a location that the functions of Windows take, and that leads to the file the Worker names', () => {
    const code = '[import.meta.url, import.meta.dirname, __filename]';
    const [url, dirname, filename] = JSON.parse(writeModuleLocation(ts, code, MODULE, { drive: 'C:' }));
    const inWorker: string[] = JSON.parse(located(code));

    expect(fileURLToPath(url, { windows: true })).toBe(filename);
    expect(win32.dirname(filename)).toBe(dirname);
    expect(bundledPathOf(win32.join(dirname, '../charts/bar.widget.tsx'), true)).toBe(
      posix.join(inWorker[1], '../charts/bar.widget.tsx'),
    );
    expect(bundledPathOf(fileURLToPath(new URL('./bar.widget.tsx', url), { windows: true }), true)).toBe(
      fileURLToPath(new URL('./bar.widget.tsx', inWorker[0])),
    );
  });

  it.each([
    ['a name the module declares', `const __dirname = '/mine';\nexport const here = __dirname;\n`],
    ['a property of that name', `export const here = settings.__dirname;\n`],
    ['a string or a comment', `// import.meta.url\nexport const text = 'import.meta.url __dirname';\n`],
    ['another field of import.meta', `export const main = import.meta.main;\n`],
    ['a module that reads nothing of its location', `export const total = 1;\n`],
    ['a declaration of another package', `import { skill } from 'other';\nexport const a = skill({});\n`],
    ['a local function named like a declaration', `const skill = (a) => a;\nexport const a = skill('@frontmcp/sdk');\n`],
  ])('leaves %s as it is', (_case, code) => {
    expect(located(code)).toBe(code);
  });

  it('names the module folder to the skill declarations the module itself calls', () => {
    const code = [
      `import { skill as declare, skillDir, Skill, Tool } from '@frontmcp/sdk';`,
      `export const review = declare({ name: 'review' });`,
      `export const handbook = await skillDir('./handbook');`,
      `let Notes = class Notes {};`,
      `Notes = __decorate([Skill({ name: 'notes' }), Tool({})], Notes);`,
      `export const remote = Skill.remote('https://example.com', 'remote');`,
      `export const later = [{}].map(declare);`,
      ``,
    ].join('\n');

    expect(located(code).split('\n')).toEqual([
      `import { skill as declare, skillDir, Skill, Tool } from '@frontmcp/sdk';`,
      `export const review = __frontmcpDeclaredIn("/frontmcp-project/src/my tools", declare)({ name: 'review' });`,
      `export const handbook = await __frontmcpDeclaredIn("/frontmcp-project/src/my tools", skillDir)('./handbook');`,
      `let Notes = class Notes {};`,
      `Notes = __decorate([__frontmcpDeclaredIn("/frontmcp-project/src/my tools", Skill)({ name: 'notes' }), Tool({})], Notes);`,
      `export const remote = Skill.remote('https://example.com', 'remote');`,
      `export const later = [{}].map(declare);`,
      `import { declaredIn as __frontmcpDeclaredIn } from '@frontmcp/sdk';`,
      ``,
    ]);
  });

  it('names the module folder to the @App() and @FrontMcp() the module declares', () => {
    const code = [
      `import { App, FrontMcp, app } from '@frontmcp/sdk';`,
      `Desk = __decorate([App({ name: 'desk' })], Desk);`,
      `Server = __decorate([FrontMcp({ apps: [Desk, app({ name: 'b' }), App.remote('https://example.com')] })], Server);`,
      ``,
    ].join('\n');
    const declared = (name: string) => `__frontmcpDeclaredIn("/frontmcp-project/src/my tools", ${name})`;

    expect(located(code).split('\n').slice(1, 3)).toEqual([
      `Desk = __decorate([${declared('App')}({ name: 'desk' })], Desk);`,
      `Server = __decorate([${declared('FrontMcp')}({ apps: [Desk, ${declared('app')}({ name: 'b' }), App.remote('https://example.com')] })], Server);`,
    ]);
  });

  it('names the module folder to a declaration of a namespace import, and to one that another module exports again', () => {
    const code = [
      `import * as frontmcp from '@frontmcp/sdk';`,
      `import { skill } from './sdk.js';`,
      `import { app } from 'other';`,
      `export const a = frontmcp.skill({ name: 'a' });`,
      `export const b = skill({ name: 'b' });`,
      `export const c = [app({}), frontmcp.tool({}), frontmcp.App.remote('https://example.com')];`,
      ``,
    ].join('\n');
    const declared = (name: string) => `__frontmcpDeclaredIn("/frontmcp-project/src/my tools", ${name})`;

    expect(located(code).split('\n').slice(3, 6)).toEqual([
      `export const a = ${declared('frontmcp.skill')}({ name: 'a' });`,
      `export const b = ${declared('skill')}({ name: 'b' });`,
      `export const c = [app({}), frontmcp.tool({}), frontmcp.App.remote('https://example.com')];`,
    ]);
  });

  it('names the module folder to a declaration of a namespace import from a module that exports it again', () => {
    const code = [
      `import * as barrel from './sdk-barrel.js';`,
      `import * as aliased from '@app/sdk';`,
      `import * as other from 'other';`,
      `export const a = await barrel.skillDir('./a');`,
      `export const b = aliased.skill({ name: 'b' });`,
      `export const c = other.skill({ name: 'c' });`,
      ``,
    ].join('\n');
    const emittedPathOf = (specifier: string) => (specifier === '@app/sdk' ? './sdk.js' : undefined);
    const declared = (name: string) => `__frontmcpDeclaredIn("/frontmcp-project/src/my tools", ${name})`;

    expect(located(code, emittedPathOf).split('\n').slice(3, 6)).toEqual([
      `export const a = await ${declared('barrel.skillDir')}('./a');`,
      `export const b = ${declared('aliased.skill')}({ name: 'b' });`,
      `export const c = other.skill({ name: 'c' });`,
    ]);
  });

  it('keeps the comment that names the source map last', () => {
    const code = `import { skill } from '@frontmcp/sdk';\nexport const a = skill({});\n//# sourceMappingURL=a.js.map`;

    expect(located(code).split('\n').slice(-2)).toEqual([
      `import { declaredIn as __frontmcpDeclaredIn } from '@frontmcp/sdk';`,
      `//# sourceMappingURL=a.js.map`,
    ]);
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
