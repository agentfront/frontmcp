import type { AutoFix, AutoFixContext } from './auto-fix';
import { applyEdits, parseSource, referencesTo, type TextEdit } from './typescript';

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
      edits.push({ start: imported.getStart(parsed.sourceFile), end: imported.end, text: replacement });
      if (element.propertyName || !ts.isImportDeclaration(statement) || !ts.isIdentifier(element.name)) continue;
      for (const reference of referencesTo(ts, parsed, element.name)) {
        edits.push({ start: reference.getStart(parsed.sourceFile), end: reference.end, text: replacement });
      }
    }
  }
  return edits;
}
