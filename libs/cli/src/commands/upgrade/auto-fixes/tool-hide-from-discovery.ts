import type { CallExpression, ObjectLiteralExpression } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  applyEdits,
  importedBindings,
  lineOf,
  parseSource,
  propertyNamed,
  propertyRemoval,
  referencesTo,
  unwrapParentheses,
  type TextEdit,
} from './typescript';

const BUILDERS = ['Tool', 'tool', 'FrontMcpTool', 'frontMcpTool'];

/**
 * BC2-181: a tool's `hideFromDiscovery` is removed. In `@Tool({...})` and `tool({...})`, `hideFromDiscovery: true`
 * becomes `visibility: 'hidden'`, and `false`, or one beside a `visibility`, is deleted; any other value is noted.
 */
export const toolHideFromDiscovery: AutoFix = {
  id: 'tool-hide-from-discovery',
  run(context: AutoFixContext): void {
    const ts = context.ts;
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('hideFromDiscovery')) continue;
      const parsed = parseSource(ts, file, text);
      const edits: TextEdit[] = [];
      for (const builder of BUILDERS) {
        for (const binding of importedBindings(ts, parsed.sourceFile, ['@frontmcp/sdk'], builder)) {
          for (const reference of referencesTo(ts, parsed, binding)) {
            const call = reference.parent;
            if (!ts.isCallExpression(call) || call.expression !== reference) continue;
            edits.push(...editsIn(context, file, call));
          }
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function editsIn(context: AutoFixContext, file: string, call: CallExpression): TextEdit[] {
  const ts = context.ts;
  const metadata = call.arguments[0] && unwrapParentheses(ts, call.arguments[0]);
  if (!metadata || !ts.isObjectLiteralExpression(metadata)) return [];
  const option = propertyNamed(ts, metadata, 'hideFromDiscovery');
  if (!option) return [];
  const sourceFile = call.getSourceFile();
  const value = ts.isPropertyAssignment(option) ? unwrapParentheses(ts, option.initializer) : undefined;
  const isTrue = value?.kind === ts.SyntaxKind.TrueKeyword;
  if (propertyNamed(ts, metadata, 'visibility') || value?.kind === ts.SyntaxKind.FalseKeyword) {
    return [propertyRemoval(ts, sourceFile.text, metadata, option)];
  }
  if (isTrue) {
    return [{ start: option.getStart(sourceFile), end: option.end, text: `visibility: ${hiddenLiteral(metadata)}` }];
  }
  context.note(file, lineOf(sourceFile, option), "set visibility: 'hidden' where hideFromDiscovery is true");
  return [];
}

/** `'hidden'` in the quotes the metadata's first string uses. */
function hiddenLiteral(metadata: ObjectLiteralExpression): string {
  const quote = /["']/.exec(metadata.getText())?.[0] ?? "'";
  return `${quote}hidden${quote}`;
}
