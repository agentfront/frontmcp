import type { CallExpression, Identifier, SourceFile } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  applyEdits,
  importedBindings,
  parseSource,
  propertyNamed,
  propertyRemoval,
  propertyRename,
  referencesTo,
  unwrapParentheses,
  type TextEdit,
} from './typescript';

const MODULE = '@frontmcp/plugin-codecall';

/** BC2-184: CodeCall's `vm.maxSteps`, the old name of `vm.maxToolCalls`, is removed; `CodeCallPlugin.init()` renames it. */
export const codecallMaxSteps: AutoFix = {
  id: 'codecall-max-steps',
  run(context: AutoFixContext): void {
    const ts = context.ts;
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('maxSteps') || !text.includes(MODULE)) continue;
      const parsed = parseSource(ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of pluginBindings(context, parsed.sourceFile)) {
        for (const reference of referencesTo(ts, parsed, binding)) {
          const access = reference.parent;
          const call = access.parent;
          if (!ts.isPropertyAccessExpression(access) || access.name.text !== 'init') continue;
          if (!ts.isCallExpression(call) || call.expression !== access) continue;
          edits.push(...renameIn(context, call));
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

/** The names `CodeCallPlugin` is imported under, by name or as the default export. */
function pluginBindings(context: AutoFixContext, sourceFile: SourceFile): Identifier[] {
  const ts = context.ts;
  const defaults = sourceFile.statements.flatMap((statement) =>
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === MODULE &&
    statement.importClause?.name
      ? [statement.importClause.name]
      : [],
  );
  return [...importedBindings(ts, sourceFile, [MODULE], 'CodeCallPlugin'), ...defaults];
}

function renameIn(context: AutoFixContext, call: CallExpression): TextEdit[] {
  const ts = context.ts;
  const options = call.arguments[0] && unwrapParentheses(ts, call.arguments[0]);
  if (!options || !ts.isObjectLiteralExpression(options)) return [];
  const vm = propertyNamed(ts, options, 'vm');
  const vmValue = vm && ts.isPropertyAssignment(vm) ? unwrapParentheses(ts, vm.initializer) : undefined;
  if (!vmValue || !ts.isObjectLiteralExpression(vmValue)) return [];
  const maxSteps = propertyNamed(ts, vmValue, 'maxSteps');
  if (!maxSteps) return [];
  const sourceFile = call.getSourceFile();
  // 1.x refused a maxSteps unlike maxToolCalls, so beside one it is the same budget
  if (propertyNamed(ts, vmValue, 'maxToolCalls')) return [propertyRemoval(ts, sourceFile.text, vmValue, maxSteps)];
  return [propertyRename(ts, sourceFile, maxSteps, 'maxToolCalls')];
}
