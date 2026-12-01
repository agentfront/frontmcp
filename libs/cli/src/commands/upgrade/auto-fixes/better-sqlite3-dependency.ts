import * as path from 'path';

import type { CallExpression, Node, SourceFile } from 'typescript';

import { DEPENDENCY_FIELDS, readManifest, stringifyManifest } from '../project';
import type { AutoFix, AutoFixContext } from './auto-fix';
import { parseSource, type TypeScript } from './typescript';

const STORAGE_PACKAGE = '@frontmcp/storage-sqlite';
const DRIVER_PACKAGE = 'better-sqlite3';
/** The peer range @frontmcp/storage-sqlite 1.14 declares; up to 1.13 it installed this as its own optional dependency. */
const DRIVER_RANGE = '^12.6.2';

/**
 * BC-060: `better-sqlite3` is an optional peer of `@frontmcp/storage-sqlite`. A package whose
 * own code imports `better-sqlite3` without depending on it gets it added to its `dependencies`.
 */
export const betterSqlite3Dependency: AutoFix = {
  id: 'better-sqlite3-dependency',
  run(context: AutoFixContext): void {
    const manifestDirs = context.manifests.map((manifest) => path.dirname(manifest));
    const importingDirs = new Set(
      context.sourceFiles
        .filter((file) => importsDriverAtRuntime(context, file))
        .map((file) => nearestDirectory(file, manifestDirs)),
    );
    for (const manifest of context.manifests) {
      if (!importingDirs.has(path.dirname(manifest))) continue;
      const text = context.read(manifest);
      const json = readManifest(manifest, text);
      const declared = DEPENDENCY_FIELDS.map((field) => json[field] ?? {});
      if (!declared.some((dependencies) => STORAGE_PACKAGE in dependencies)) continue;
      if (declared.some((dependencies) => DRIVER_PACKAGE in dependencies)) continue;
      json.dependencies = { ...json.dependencies, [DRIVER_PACKAGE]: DRIVER_RANGE };
      context.write(manifest, stringifyManifest(json, text));
    }
  },
};

function importsDriverAtRuntime(context: AutoFixContext, file: string): boolean {
  const text = context.read(file);
  if (!text.includes(DRIVER_PACKAGE)) return false;
  const { sourceFile } = parseSource(context.ts, file, text);
  return containsRuntimeImport(context.ts, sourceFile);
}

/** `import`, `export ... from`, `import x = require()`, `require()` and `import()`; type-only imports need no driver. */
function containsRuntimeImport(ts: TypeScript, sourceFile: SourceFile): boolean {
  let found = false;
  const isDriver = (node: Node | undefined): boolean =>
    node !== undefined && ts.isStringLiteralLike(node) && node.text === DRIVER_PACKAGE;
  const visit = (node: Node): void => {
    if (found) return;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && isDriver(node.moduleSpecifier)) found = true;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && isDriver(node.moduleSpecifier)) found = true;
    const requiredByImportEquals =
      ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference);
    if (requiredByImportEquals && isDriver(node.moduleReference.expression)) found = true;
    if (ts.isCallExpression(node) && isRequireOrImport(ts, node) && isDriver(node.arguments[0])) found = true;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function isRequireOrImport(ts: TypeScript, call: CallExpression): boolean {
  if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  return ts.isIdentifier(call.expression) && call.expression.text === 'require';
}

function nearestDirectory(file: string, directories: string[]): string | undefined {
  const containing = directories.filter((dir) => file.startsWith(dir + path.sep));
  return containing.sort((first, second) => second.length - first.length)[0];
}
