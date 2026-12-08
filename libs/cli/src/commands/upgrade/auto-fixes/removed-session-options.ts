import type { CallExpression, ObjectLiteralElementLike, ObjectLiteralExpression } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  applyEdits,
  importedBindings,
  parseSource,
  referencesTo,
  unwrapParentheses,
  type TextEdit,
  type TypeScript,
} from './typescript';

/** BC2-053: `@FrontMcp({ session })` and `transport.sessionMode`, ignored since 1.0, are removed from the config. */
export const removedSessionOptions: AutoFix = {
  id: 'removed-session-options',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('FrontMcp') || !/session/.test(text)) continue;
      const parsed = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of importedBindings(context.ts, parsed.sourceFile, ['@frontmcp/sdk'], 'FrontMcp')) {
        for (const reference of referencesTo(context.ts, parsed, binding)) {
          const call = reference.parent;
          if (!context.ts.isCallExpression(call) || call.expression !== reference) continue;
          edits.push(...removalsIn(context, parsed.sourceFile.text, call));
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function removalsIn(context: AutoFixContext, text: string, call: CallExpression): TextEdit[] {
  const ts = context.ts;
  const config = call.arguments[0] && unwrapParentheses(ts, call.arguments[0]);
  if (!config || !ts.isObjectLiteralExpression(config)) return [];
  const removals = [propertyNamed(context, config, 'session')];
  const transport = propertyNamed(context, config, 'transport');
  if (transport && ts.isPropertyAssignment(transport)) {
    const transportValue = unwrapParentheses(ts, transport.initializer);
    if (ts.isObjectLiteralExpression(transportValue))
      removals.push(propertyNamed(context, transportValue, 'sessionMode'));
  }
  return removals
    .filter((property): property is ObjectLiteralElementLike => property !== undefined)
    .map((property) => removalOf(ts, text, property));
}

function propertyNamed(
  context: AutoFixContext,
  literal: ObjectLiteralExpression,
  name: string,
): ObjectLiteralElementLike | undefined {
  return literal.properties.find(
    (property) =>
      (context.ts.isPropertyAssignment(property) || context.ts.isShorthandPropertyAssignment(property)) &&
      (context.ts.isIdentifier(property.name) || context.ts.isStringLiteral(property.name)) &&
      property.name.text === name,
  );
}

/** The edit that deletes a property, with its leading comments and line, and the comma after it (comments before it too). */
function removalOf(ts: TypeScript, text: string, property: ObjectLiteralElementLike): TextEdit {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    text,
    undefined,
    property.end,
  );
  const end = scanner.scan() === ts.SyntaxKind.CommaToken ? scanner.getTokenEnd() : property.end;
  return { start: property.getFullStart(), end, text: '' };
}
