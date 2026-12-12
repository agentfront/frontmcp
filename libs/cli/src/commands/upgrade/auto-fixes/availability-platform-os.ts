import type { Node, SourceFile } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  applyEdits,
  lineOf,
  parseSource,
  propertyNamed,
  propertyRename,
  unwrapParentheses,
  type TextEdit,
  type TypeScript,
} from './typescript';

/**
 * BC2-182: `platform`, the old name of `os`, is removed from `availableWhen` and `RuntimeContext`. Each `platform` in an
 * `availableWhen: {...}` literal becomes `os` (one beside an `os` is noted), and `.platform` read off
 * `getRuntimeContext()` or a `runtimeContext` becomes `.os`.
 */
export const availabilityPlatformOs: AutoFix = {
  id: 'availability-platform-os',
  run(context: AutoFixContext): void {
    const ts = context.ts;
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('platform') || !/availableWhen|untimeContext/.test(text)) continue;
      const { sourceFile } = parseSource(ts, file, text);
      const edits: TextEdit[] = [];
      const visit = (node: Node): void => {
        edits.push(...availabilityEdits(context, file, sourceFile, node), ...runtimeContextEdits(ts, sourceFile, node));
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function availabilityEdits(context: AutoFixContext, file: string, sourceFile: SourceFile, node: Node): TextEdit[] {
  const ts = context.ts;
  if (!ts.isPropertyAssignment(node) || !ts.isIdentifier(node.name) || node.name.text !== 'availableWhen') return [];
  const value = unwrapParentheses(ts, node.initializer);
  if (!ts.isObjectLiteralExpression(value)) return [];
  const platform = propertyNamed(ts, value, 'platform');
  if (!platform) return [];
  if (propertyNamed(ts, value, 'os')) {
    context.note(file, lineOf(sourceFile, platform), 'merge availableWhen.platform into availableWhen.os');
    return [];
  }
  return [propertyRename(ts, sourceFile, platform, 'os')];
}

function runtimeContextEdits(ts: TypeScript, sourceFile: SourceFile, node: Node): TextEdit[] {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'platform') return [];
  const target = unwrapParentheses(ts, node.expression);
  const isRuntimeContext =
    (ts.isPropertyAccessExpression(target) && target.name.text === 'runtimeContext') ||
    (ts.isCallExpression(target) &&
      ts.isIdentifier(target.expression) &&
      target.expression.text === 'getRuntimeContext');
  return isRuntimeContext ? [{ start: node.name.getStart(sourceFile), end: node.name.end, text: 'os' }] : [];
}
