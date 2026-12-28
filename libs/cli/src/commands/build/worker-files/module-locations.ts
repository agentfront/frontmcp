import * as path from 'path';
import { pathToFileURL } from 'url';

import type { Identifier, Node } from 'typescript';

import {
  applyEdits,
  importedBindings,
  parseSource,
  referencesTo,
  type ParsedSource,
  type TextEdit,
  type TypeScript,
} from '../../upgrade/auto-fixes/typescript';

const SDK = '@frontmcp/sdk';

/** The declarations whose relative paths start from the calling module's folder, which the SDK reads from the stack. */
const DECLARATIONS = [
  ...['Skill', 'FrontMcpSkill', 'skill', 'frontMcpSkill', 'skillDir', 'loadSkillDirectory'],
  ...['FrontMcp', 'App', 'FrontMcpApp', 'app', 'frontMcpApp'],
];

const DECLARES = new RegExp(`\\b(${DECLARATIONS.join('|')})\\b`);

const DECLARED_IN = '__frontmcpDeclaredIn';

const READS_ITS_LOCATION = /\bimport\.meta\b|\b__dirname\b|\b__filename\b/;

function isImportMeta(ts: TypeScript, node: Node): boolean {
  return ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function isFreeName(ts: TypeScript, { checker }: ParsedSource, node: Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return !checker.getShorthandAssignmentValueSymbol(parent);
  return !checker.getSymbolAtLocation(node);
}

interface ModuleLocation {
  url: string;
  dirname: string;
  filename: string;
}

/** What Node gives the module at `modulePath` as its location; with a `drive`, on Windows. */
function locationOf(modulePath: string, drive: string | undefined): ModuleLocation {
  const { join, dirname } = drive ? path.win32 : path.posix;
  const filename = join(drive ?? '/', modulePath);
  const url = pathToFileURL(filename, { windows: drive !== undefined }).href;
  return { url, dirname: dirname(filename), filename };
}

function locationEdits(ts: TypeScript, parsed: ParsedSource, location: ModuleLocation): TextEdit[] {
  const { sourceFile } = parsed;
  const metaValues: Record<string, string> = { ...location };
  const globals: Record<string, string> = { __dirname: location.dirname, __filename: location.filename };
  const edits: TextEdit[] = [];
  const replace = (node: Node, text: string) => edits.push({ start: node.getStart(sourceFile), end: node.end, text });

  const visit = (node: Node): void => {
    if (ts.isPropertyAccessExpression(node) && isImportMeta(ts, node.expression)) {
      const value = Object.hasOwn(metaValues, node.name.text) ? metaValues[node.name.text] : undefined;
      if (value !== undefined) replace(node, JSON.stringify(value));
      return;
    }
    if (isImportMeta(ts, node)) {
      replace(node, `({ ...import.meta, ...${JSON.stringify(location)} })`);
      return;
    }
    if (ts.isIdentifier(node) && Object.hasOwn(globals, node.text) && isFreeName(ts, parsed, node)) {
      const value = JSON.stringify(globals[node.text]);
      replace(node, ts.isShorthandPropertyAssignment(node.parent) ? `${node.text}: ${value}` : value);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edits;
}

/** `sdk` in `import * as sdk from '@frontmcp/sdk'`, for an import from one of `modules`. */
function namespaceBindings(ts: TypeScript, { sourceFile }: ParsedSource, modules: string[]): Identifier[] {
  return sourceFile.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
    const bindings = statement.importClause?.namedBindings;
    const isNamespace = bindings && ts.isNamespaceImport(bindings) && modules.includes(statement.moduleSpecifier.text);
    return isNamespace ? [bindings.name] : [];
  });
}

/** The modules a declaration is imported from: the SDK, or a module of the project that may export it again. */
function declaringModules(ts: TypeScript, { sourceFile }: ParsedSource, emittedPathOf?: EmittedPathLookup): string[] {
  const imported = sourceFile.statements.flatMap((statement) =>
    ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      ? [statement.moduleSpecifier.text]
      : [],
  );
  return imported.filter((name) => name === SDK || name.startsWith('.') || emittedPathOf?.(name));
}

function declarationEdits(
  ts: TypeScript,
  parsed: ParsedSource,
  { dirname }: ModuleLocation,
  emittedPathOf?: EmittedPathLookup,
): TextEdit[] {
  const { sourceFile } = parsed;
  const modules = declaringModules(ts, parsed, emittedPathOf);
  const named: Node[] = DECLARATIONS.flatMap((name) => importedBindings(ts, sourceFile, modules, name)).flatMap(
    (binding) => referencesTo(ts, parsed, binding),
  );
  const ofNamespace = namespaceBindings(ts, parsed, modules)
    .flatMap((binding) => referencesTo(ts, parsed, binding))
    .map(({ parent }) => parent)
    .filter((node) => ts.isPropertyAccessExpression(node) && DECLARATIONS.includes(node.name.text));
  return [...named, ...ofNamespace]
    .filter((node) => ts.isCallExpression(node.parent) && node.parent.expression === node)
    .map((callee) => ({
      start: callee.getStart(sourceFile),
      end: callee.end,
      text: `${DECLARED_IN}(${JSON.stringify(dirname)}, ${callee.getText(sourceFile)})`,
    }));
}

/** Points each import through a tsconfig path alias at the compiled module, whose location is written in too. */
function aliasEdits(ts: TypeScript, { sourceFile }: ParsedSource, emittedPathOf: EmittedPathLookup): TextEdit[] {
  const edits: TextEdit[] = [];
  const visit = (node: Node): void => {
    const isDynamicImport = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : isDynamicImport
          ? node.arguments[0]
          : undefined;
    if (specifier && ts.isStringLiteral(specifier)) {
      const emittedPath = emittedPathOf(specifier.text);
      const start = specifier.getStart(sourceFile);
      if (emittedPath) edits.push({ start, end: specifier.end, text: JSON.stringify(emittedPath) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edits;
}

/** The relative path of the compiled module an import through a path alias means; undefined for any other import. */
export type EmittedPathLookup = (specifier: string) => string | undefined;

/**
 * A compiled module's code with `modulePath` written in where it reads its location. Every line keeps its number.
 * With a `drive`, the location is written as Windows has it, for the start of the server in a build there.
 */
export function writeModuleLocation(
  ts: TypeScript,
  code: string,
  modulePath: string,
  { emittedPathOf, drive }: { emittedPathOf?: EmittedPathLookup; drive?: string } = {},
): string {
  const declares = DECLARES.test(code);
  if (!declares && !emittedPathOf && !READS_ITS_LOCATION.test(code)) return code;

  const parsed = parseSource(ts, modulePath, code);
  const location = locationOf(modulePath, drive);
  const declarations = declares ? declarationEdits(ts, parsed, location, emittedPathOf) : [];
  const aliases = emittedPathOf ? aliasEdits(ts, parsed, emittedPathOf) : [];
  const located = applyEdits(code, [...locationEdits(ts, parsed, location), ...declarations, ...aliases]);
  return declarations.length > 0 ? withLastLine(located, importOfDeclaredIn()) : located;
}

function importOfDeclaredIn(): string {
  return `import { declaredIn as ${DECLARED_IN} } from '${SDK}';\n`;
}

/** Adds `line` at the end of the module, where it moves no other line, before the comment that names its source map. */
function withLastLine(code: string, line: string): string {
  const sourceMap = code.lastIndexOf('\n//# sourceMappingURL=');
  if (sourceMap === -1) return `${code}${code.endsWith('\n') ? '' : '\n'}${line}`;
  return `${code.slice(0, sourceMap + 1)}${line}${code.slice(sourceMap + 1)}`;
}
