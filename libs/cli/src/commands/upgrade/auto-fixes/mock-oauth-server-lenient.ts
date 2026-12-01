import type { NewExpression } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  appendToLiteral,
  applyEdits,
  importedBindings,
  lineOf,
  literalPropertyNames,
  parseSource,
  referencesTo,
  type ParsedSource,
  type TextEdit,
} from './typescript';

const MODULES = ['@frontmcp/testing', '@frontmcp/auth/testing'];
const LENIENT_OPTIONS: ReadonlyArray<readonly [name: string, source: string]> = [
  ['pkce', "pkce: 'lenient'"],
  ['resourceIndicators', 'resourceIndicators: false'],
];
const UNRECOGNISED_OPTIONS =
  "MockOAuthServer options built elsewhere: set pkce: 'lenient' and resourceIndicators: false there, or send S256 PKCE";

/**
 * BC-059: `MockOAuthServer` requires S256 PKCE and honours resource indicators by default.
 * Each `new MockOAuthServer(...)` that sets neither option keeps the 1.13 behaviour its tests were written for.
 */
export const mockOAuthServerLenient: AutoFix = {
  id: 'mock-oauth-server-lenient',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('MockOAuthServer')) continue;
      const parsed = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of importedBindings(context.ts, parsed.sourceFile, MODULES, 'MockOAuthServer')) {
        for (const reference of referencesTo(context.ts, parsed, binding)) {
          const construction = reference.parent;
          if (!context.ts.isNewExpression(construction) || construction.expression !== reference) continue;
          const edit = keepLenientDefaults(context, parsed, file, construction);
          if (edit) edits.push(edit);
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function keepLenientDefaults(
  context: AutoFixContext,
  parsed: ParsedSource,
  file: string,
  construction: NewExpression,
): TextEdit | undefined {
  const ts = context.ts;
  const args = construction.arguments ?? [];
  if (args.some((argument) => ts.isSpreadElement(argument))) {
    context.note(file, lineOf(parsed.sourceFile, construction), UNRECOGNISED_OPTIONS);
    return undefined;
  }
  if (args.length === 1) {
    const lenientOptions = LENIENT_OPTIONS.map(([, source]) => source).join(', ');
    return { start: args[0].end, end: args[0].end, text: `, { ${lenientOptions} }` };
  }
  const options = args[1];
  if (args.length !== 2 || !ts.isObjectLiteralExpression(options)) {
    context.note(file, lineOf(parsed.sourceFile, construction), UNRECOGNISED_OPTIONS);
    return undefined;
  }
  const names = literalPropertyNames(ts, options);
  if (!names) {
    context.note(file, lineOf(parsed.sourceFile, options), UNRECOGNISED_OPTIONS);
    return undefined;
  }
  const missing = LENIENT_OPTIONS.filter(([name]) => !names.has(name)).map(([, source]) => source);
  if (missing.length === 0) return undefined;
  return appendToLiteral(parsed.sourceFile, options, missing);
}
