import type { Identifier, Node, SourceFile } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import { applyEdits, isLocalExportName, parseSource, referencesTo, type TextEdit, type TypeScript } from './typescript';

const MODULES = ['@frontmcp/auth', '@frontmcp/auth/schemas', '@frontmcp/sdk'];

const RENAMED: Readonly<Record<string, string>> = {
  orchestratedLocalSchema: 'localAuthSchema',
  orchestratedRemoteSchema: 'remoteAuthSchema',
  OrchestratedLocalOptions: 'LocalAuthOptions',
  OrchestratedLocalOptionsInput: 'LocalAuthOptionsInput',
  OrchestratedRemoteOptions: 'RemoteAuthOptions',
  OrchestratedRemoteOptionsInput: 'RemoteAuthOptionsInput',
  OrchestratedAuthOptions: 'LocalOrRemoteAuthOptions',
  OrchestratedAuthOptionsInput: 'LocalOrRemoteAuthOptionsInput',
  OrchestratedLocalOptionsInterface: 'LocalAuthOptionsInterface',
  OrchestratedRemoteOptionsInterface: 'RemoteAuthOptionsInterface',
  OrchestratedAuthOptionsInterface: 'LocalOrRemoteAuthOptionsInterface',
};

/** BC2-055: the `Orchestrated*` auth aliases are removed; imports of them use the names they aliased. */
export const orchestratedAuthAliases: AutoFix = {
  id: 'orchestrated-auth-aliases',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!/orchestrated/i.test(text)) continue;
      const edits = renameEdits(context, file, text);
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function renameEdits(context: AutoFixContext, file: string, text: string): TextEdit[] {
  const ts = context.ts;
  const parsed = parseSource(ts, file, text);
  const names = identifierNames(ts, parsed.sourceFile);
  const edits: TextEdit[] = [];
  for (const statement of parsed.sourceFile.statements) {
    const isAliasModule =
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      MODULES.includes(statement.moduleSpecifier.text);
    if (!isAliasModule) continue;
    const named = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause;
    if (!named || !(ts.isNamedImports(named) || ts.isNamedExports(named))) continue;
    for (const element of named.elements) {
      const imported = element.propertyName ?? element.name;
      const replacement = RENAMED[imported.text];
      if (!replacement) continue;
      const start = imported.getStart(parsed.sourceFile);
      const renamesUses = !element.propertyName && ts.isImportDeclaration(statement) && ts.isIdentifier(element.name);
      if (renamesUses && names.has(replacement)) {
        edits.push({ start, end: imported.end, text: `${replacement} as ${imported.text}` });
        continue;
      }
      edits.push({ start, end: imported.end, text: replacement });
      if (!renamesUses) continue;
      for (const reference of referencesTo(ts, parsed, element.name as Identifier, { namedUses: true })) {
        edits.push(renameEdit(ts, parsed.sourceFile, reference, replacement));
      }
    }
  }
  return edits;
}

/** Renames a use of an import; a `{ name }` property or an `export { name }` keeps its own name. */
function renameEdit(ts: TypeScript, sourceFile: SourceFile, reference: Identifier, replacement: string): TextEdit {
  const start = reference.getStart(sourceFile);
  if (ts.isShorthandPropertyAssignment(reference.parent)) {
    return { start, end: reference.end, text: `${reference.text}: ${replacement}` };
  }
  if (isLocalExportName(ts, reference)) {
    return { start, end: reference.end, text: `${replacement} as ${reference.text}` };
  }
  return { start, end: reference.end, text: replacement };
}

/** Every identifier the file spells, so a rename never takes a name already in use. */
function identifierNames(ts: TypeScript, sourceFile: SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}
