import type { Expression, Node } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import { applyEdits, parseSource, type TextEdit, type TypeScript } from './typescript';

const REMOVED_MODE = 'hybrid';
const REPLACEMENT = 'static';

/**
 * BC2-043: `servingMode: 'hybrid'` is removed; 2.0 serves it as `'static'`. Each `servingMode`
 * property or assignment whose value is the string `'hybrid'` (a tool's `ui`, an `@App` or
 * `@FrontMcp` `ui` default, or any object, in TypeScript or JavaScript) gets `'static'`, in the
 * same quotes. A cast such as `'hybrid' as WidgetServingMode` keeps its cast.
 */
export const servingModeHybrid: AutoFix = {
  id: 'serving-mode-hybrid',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('servingMode') || !text.includes(REMOVED_MODE)) continue;
      const { sourceFile } = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      const visit = (node: Node): void => {
        const value = servingModeValue(context.ts, node);
        const literal = value && hybridLiteral(context.ts, value);
        if (literal) edits.push(replaceValue(sourceFile.text, literal));
        context.ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

/** The value of `servingMode: ...` (also quoted) or of `<target>.servingMode = ...`. */
function servingModeValue(ts: TypeScript, node: Node): Expression | undefined {
  if (ts.isPropertyAssignment(node)) {
    const name = node.name;
    const named = (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'servingMode';
    return named ? node.initializer : undefined;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const target = node.left;
    return ts.isPropertyAccessExpression(target) && target.name.text === 'servingMode' ? node.right : undefined;
  }
  return undefined;
}

/** The `'hybrid'` literal of a value, through parentheses, `as` and `satisfies`. */
function hybridLiteral(ts: TypeScript, value: Expression): Expression | undefined {
  let current: Expression = value;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  if (!ts.isStringLiteral(current) && !ts.isNoSubstitutionTemplateLiteral(current)) return undefined;
  return current.text === REMOVED_MODE ? current : undefined;
}

/** The literal with `static` between its own quotes. */
function replaceValue(text: string, literal: Expression): TextEdit {
  const start = literal.getStart();
  const end = literal.getEnd();
  const quote = text[start];
  return { start, end, text: `${quote}${REPLACEMENT}${quote}` };
}
