import type {
  ExportSpecifier,
  Identifier,
  Node,
  ObjectLiteralElementLike,
  ObjectLiteralExpression,
  ScriptKind,
  SourceFile,
  TypeChecker,
} from 'typescript';

export type TypeScript = typeof import('typescript');

export interface ParsedSource {
  sourceFile: SourceFile;
  checker: TypeChecker;
}

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

export const TYPESCRIPT_FILE_PATTERN = /\.(ts|tsx|mts|cts)$/;

/** The project's own TypeScript, else one installed next to the CLI. */
export function loadTypeScript(projectRoot: string): TypeScript | undefined {
  try {
    return require(require.resolve('typescript', { paths: [projectRoot, __dirname] })) as TypeScript;
  } catch {
    return undefined;
  }
}

/** Parses one file and binds it on its own: imports stay unresolved, but local names resolve to their declarations. */
export function parseSource(ts: TypeScript, file: string, text: string): ParsedSource {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(ts, file));
  const options = { noResolve: true, noLib: true, allowJs: true, noEmit: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file ? sourceFile : undefined);
  host.fileExists = (name) => name === file;
  host.readFile = () => undefined;
  const program = ts.createProgram({ rootNames: [file], options, host });
  return { sourceFile, checker: program.getTypeChecker() };
}

function scriptKindOf(ts: TypeScript, file: string): ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** The local names `import { exportName } from '<one of moduleNames>'` binds, aliases included. */
export function importedBindings(
  ts: TypeScript,
  sourceFile: SourceFile,
  moduleNames: readonly string[],
  exportName: string,
): Identifier[] {
  const bindings: Identifier[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!moduleNames.includes(statement.moduleSpecifier.text)) continue;
    const namedBindings = statement.importClause?.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) continue;
    for (const element of namedBindings.elements) {
      if ((element.propertyName ?? element.name).text === exportName) bindings.push(element.name);
    }
  }
  return bindings;
}

/**
 * Identifiers that refer to `binding`; a local declaration of the same name shadows it and is left out.
 * `namedUses` adds the names that also name something else: `{ binding }` shorthand properties and local
 * `export { binding }` specifiers.
 */
export function referencesTo(
  ts: TypeScript,
  parsed: ParsedSource,
  binding: Identifier,
  options: { namedUses?: boolean } = {},
): Identifier[] {
  const symbol = parsed.checker.getSymbolAtLocation(binding);
  if (!symbol) return [];
  const symbolOf = (node: Identifier) => {
    const parent = node.parent;
    if (options.namedUses && ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
      return parsed.checker.getShorthandAssignmentValueSymbol(parent);
    }
    if (options.namedUses && isLocalExportName(ts, node)) {
      return parsed.checker.getExportSpecifierLocalTargetSymbol(node.parent as ExportSpecifier);
    }
    return parsed.checker.getSymbolAtLocation(node);
  };
  const references: Identifier[] = [];
  const visit = (node: Node): void => {
    const isReference =
      ts.isIdentifier(node) && node !== binding && node.text === binding.text && symbolOf(node) === symbol;
    if (isReference) references.push(node);
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return references;
}

/** `name` in `export { name }` with no `from`: it names both the local binding and the export. */
export function isLocalExportName(ts: TypeScript, node: Identifier): boolean {
  const specifier = node.parent;
  return (
    ts.isExportSpecifier(specifier) &&
    specifier.name === node &&
    specifier.propertyName === undefined &&
    specifier.parent.parent.moduleSpecifier === undefined
  );
}

export function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

export function applyEdits(text: string, edits: TextEdit[]): string {
  const ordered = [...edits].sort((first, second) => second.start - first.start);
  let result = text;
  for (const edit of ordered) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/** The names an object literal sets, or `undefined` when a spread or computed name may set more. */
export function literalPropertyNames(ts: TypeScript, literal: ObjectLiteralExpression): Set<string> | undefined {
  const names = new Set<string>();
  for (const property of literal.properties) {
    if (ts.isSpreadAssignment(property)) return undefined;
    const name = property.name;
    if (!name) continue;
    if (ts.isComputedPropertyName(name) || ts.isPrivateIdentifier(name)) return undefined;
    names.add(name.text);
  }
  return names;
}

/** Adds `key: value` properties at the end of an object literal, on their own lines when it spans several. */
export function appendToLiteral(
  sourceFile: SourceFile,
  literal: ObjectLiteralExpression,
  properties: string[],
): TextEdit {
  const literalText = literal.getText(sourceFile);
  const start = literal.getStart(sourceFile);
  if (literal.properties.length === 0) {
    if (/^\{\s*\}$/.test(literalText)) return { start, end: literal.end, text: `{ ${properties.join(', ')} }` };
    return { start: start + 1, end: start + 1, text: ` ${properties.join(', ')},` };
  }
  const last = literal.properties[literal.properties.length - 1];
  if (!literalText.includes('\n')) {
    return { start: last.end, end: last.end, text: properties.map((property) => `, ${property}`).join('') };
  }
  const lineStart = sourceFile.text.lastIndexOf('\n', last.getStart(sourceFile)) + 1;
  const indent = /^[ \t]*/.exec(sourceFile.text.slice(lineStart))?.[0] ?? '';
  return { start: last.end, end: last.end, text: properties.map((property) => `,\n${indent}${property}`).join('') };
}

/** The expression inside any parentheses around it. */
export function unwrapParentheses(ts: TypeScript, node: Node): Node {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** The `name` property of an object literal: `name: value`, `'name': value` or a shorthand `name`. */
export function propertyNamed(
  ts: TypeScript,
  literal: ObjectLiteralExpression,
  name: string,
): ObjectLiteralElementLike | undefined {
  return literal.properties.find(
    (property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === name,
  );
}

/**
 * The edit that deletes a property with its leading comments and line, and the comma after it; the last property on a
 * line takes the comma before it instead, so `{ a, b }` becomes `{ a }`.
 */
export function propertyRemoval(
  ts: TypeScript,
  text: string,
  literal: ObjectLiteralExpression,
  property: ObjectLiteralElementLike,
): TextEdit {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    text,
    undefined,
    property.end,
  );
  if (scanner.scan() === ts.SyntaxKind.CommaToken) {
    return { start: property.getFullStart(), end: scanner.getTokenEnd(), text: '' };
  }
  const index = literal.properties.indexOf(property);
  const previous = index > 0 ? literal.properties[index - 1] : undefined;
  const onItsOwnLine = text.slice(property.getFullStart(), property.getStart()).includes('\n');
  if (!previous || onItsOwnLine) return { start: property.getFullStart(), end: property.end, text: '' };
  return { start: previous.end, end: property.end, text: '' };
}

/** The edit that renames a property, keeping the quotes of a quoted name; a shorthand `old` becomes `name: old`. */
export function propertyRename(
  ts: TypeScript,
  sourceFile: SourceFile,
  property: ObjectLiteralElementLike,
  name: string,
): TextEdit {
  const key = property.name as Identifier;
  const start = key.getStart(sourceFile);
  if (ts.isShorthandPropertyAssignment(property)) return { start, end: key.end, text: `${name}: ${key.text}` };
  const quote = sourceFile.text[start];
  const text = quote === "'" || quote === '"' ? `${quote}${name}${quote}` : name;
  return { start, end: key.end, text };
}
