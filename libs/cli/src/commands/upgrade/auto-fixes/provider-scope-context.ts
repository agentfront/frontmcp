import type { AutoFix, AutoFixContext } from './auto-fix';
import { applyEdits, importedBindings, parseSource, referencesTo, type TextEdit } from './typescript';

const MODULES = ['@frontmcp/di', '@frontmcp/sdk'];
const REMOVED_SCOPES = new Set(['SESSION', 'REQUEST']);

/** BC2-180: `ProviderScope.SESSION` and `ProviderScope.REQUEST`, aliases of `CONTEXT`, are removed. */
export const providerScopeContext: AutoFix = {
  id: 'provider-scope-context',
  run(context: AutoFixContext): void {
    const ts = context.ts;
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('ProviderScope') || !/\b(SESSION|REQUEST)\b/.test(text)) continue;
      const parsed = parseSource(ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of importedBindings(ts, parsed.sourceFile, MODULES, 'ProviderScope')) {
        for (const reference of referencesTo(ts, parsed, binding)) {
          const access = reference.parent;
          if (!ts.isPropertyAccessExpression(access) || access.expression !== reference) continue;
          if (!REMOVED_SCOPES.has(access.name.text)) continue;
          edits.push({ start: access.name.getStart(parsed.sourceFile), end: access.name.end, text: 'CONTEXT' });
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};
