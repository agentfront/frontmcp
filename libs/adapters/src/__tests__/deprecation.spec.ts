import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as ts from 'typescript';

const packageDirectory = join(__dirname, '../..');
const read = (file: string) => readFileSync(join(packageDirectory, file), 'utf8');

/** Each name an entry exports by itself, with the text of its `@deprecated` tag. */
function deprecationsOf(entry: string): Array<[string, string | undefined]> {
  const deprecations: Array<[string, string | undefined]> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isExportSpecifier(node)) {
      const comment = ts.getJSDocDeprecatedTag(node)?.comment;
      deprecations.push([node.name.text, ts.getTextOfJSDocComment(comment)]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(entry, read(entry), ts.ScriptTarget.ES2022, true));
  return deprecations;
}

describe('@frontmcp/adapters is deprecated', () => {
  it.each([
    ['src/index.ts', 'OpenapiAdapter', '@frontmcp/adapter-openapi'],
    ['src/openapi/index.ts', 'OpenapiAdapter', '@frontmcp/adapter-openapi'],
    ['src/skills/index.ts', 'Hs256AuditSigner', '@frontmcp/skill-bundles'],
  ])('%s marks %s and each other name it lists, naming %s', (entry, name, replacement) => {
    const deprecations = deprecationsOf(entry);
    expect(deprecations.map(([exported]) => exported)).toContain(name);
    for (const [, notice] of deprecations) expect(notice).toContain(`Import it from \`${replacement}\``);
  });

  it('names both new packages in the package description', () => {
    const { description } = JSON.parse(read('package.json'));
    expect(description).toMatch(/^Deprecated: .*@frontmcp\/adapter-openapi.*@frontmcp\/skill-bundles/);
  });
});
