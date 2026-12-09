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

const DECORATORS = ['FrontMcp', 'App'];

/** BC2-157: `auth.reopenEndedSessions`, a 1.15 option, is removed; 2.0 never reopens an ended session. */
export const reopenEndedSessions: AutoFix = {
  id: 'reopen-ended-sessions',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('reopenEndedSessions')) continue;
      const parsed = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      for (const decorator of DECORATORS) {
        for (const binding of importedBindings(context.ts, parsed.sourceFile, ['@frontmcp/sdk'], decorator)) {
          for (const reference of referencesTo(context.ts, parsed, binding)) {
            const call = reference.parent;
            if (!context.ts.isCallExpression(call) || call.expression !== reference) continue;
            edits.push(...removalsIn(context, parsed.sourceFile.text, call));
          }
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
  const auth = propertyNamed(context, config, 'auth');
  if (!auth || !ts.isPropertyAssignment(auth)) return [];
  const authValue = unwrapParentheses(ts, auth.initializer);
  if (!ts.isObjectLiteralExpression(authValue)) return [];
  const option = propertyNamed(context, authValue, 'reopenEndedSessions');
  return option ? [removalOf(ts, text, authValue, option)] : [];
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

/**
 * The edit that deletes a property with its leading comments and line, and the comma after it; the last property on a
 * line takes the comma before it instead, so `{ a, b }` becomes `{ a }`.
 */
function removalOf(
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
