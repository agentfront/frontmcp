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

const DECLARED_IN = '__frontmcpDeclaredIn';

const READS_ITS_LOCATION = /\bimport\.meta\b|\b__dirname\b|\b__filename\b/;

function isFreeName(ts: TypeScript, { checker }: ParsedSource, node: Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return !checker.getShorthandAssignmentValueSymbol(parent);
  return !checker.getSymbolAtLocation(node);
}

function locationEdits(ts: TypeScript, parsed: ParsedSource, modulePath: string): TextEdit[] {
  const { sourceFile } = parsed;
  const folder = modulePath.slice(0, modulePath.lastIndexOf('/'));
  const url = `file://${modulePath.split('/').map(encodeURIComponent).join('/')}`;
  const metaValues: Record<string, string> = { url, dirname: folder, filename: modulePath };
  const globals: Record<string, string> = { __dirname: folder, __filename: modulePath };
  const edits: TextEdit[] = [];
  const replace = (node: Node, text: string) => edits.push({ start: node.getStart(sourceFile), end: node.end, text });

  const visit = (node: Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)) {
      const value = Object.hasOwn(metaValues, node.name.text) ? metaValues[node.name.text] : undefined;
      if (value !== undefined) replace(node, JSON.stringify(value));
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

function declarationEdits(ts: TypeScript, parsed: ParsedSource, modulePath: string): TextEdit[] {
  const { sourceFile } = parsed;
  const folder = JSON.stringify(modulePath.slice(0, modulePath.lastIndexOf('/')));
  return DECLARATIONS.flatMap((name) => importedBindings(ts, sourceFile, [SDK], name))
    .flatMap((binding) => referencesTo(ts, parsed, binding))
    .filter(({ parent, ...node }) => ts.isCallExpression(parent) && parent.expression.end === node.end)
    .map((callee) => ({
      start: callee.getStart(sourceFile),
      end: callee.end,
      text: `${DECLARED_IN}(${folder}, ${callee.text})`,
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

/** A compiled module's code with `modulePath` written in where it reads its location. Every line keeps its number. */
export function writeModuleLocation(
  ts: TypeScript,
  code: string,
  modulePath: string,
  emittedPathOf?: EmittedPathLookup,
): string {
  const declares = code.includes(SDK) && DECLARATIONS.some((name) => code.includes(name));
  if (!declares && !emittedPathOf && !READS_ITS_LOCATION.test(code)) return code;

  const parsed = parseSource(ts, modulePath, code);
  const declarations = declares ? declarationEdits(ts, parsed, modulePath) : [];
  const aliases = emittedPathOf ? aliasEdits(ts, parsed, emittedPathOf) : [];
  const located = applyEdits(code, [...locationEdits(ts, parsed, modulePath), ...declarations, ...aliases]);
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
