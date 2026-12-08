import type { Node, SourceFile } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import { applyEdits, lineOf, parseSource, type TextEdit, type TypeScript } from './typescript';

const CODECALL_TOOLS = [
  'search',
  'describe',
  'execute',
  'invoke',
  'searchSkills',
  'searchKnowledge',
  'resume',
  'status',
  'cancel',
  'keep',
  'recall',
];
const DASHBOARD_TOOLS = ['graph', 'list-tools', 'list-resources'];

/** Each 1.x name of a CodeCall or dashboard tool, and its 2.0 name. */
export const RENAMED_PLUGIN_TOOLS: ReadonlyMap<string, string> = new Map([
  ...CODECALL_TOOLS.map((name) => [`codecall:${name}`, `codecall.${name}`] as const),
  ...DASHBOARD_TOOLS.map((name) => [`dashboard:${name}`, `dashboard.${name}`] as const),
]);

/** A 1.x tool name inside a longer string: `codecall:search`, but not the audit event `codecall:search:performed`. */
const RENAMED_TOOL_IN_TEXT =
  /(?:codecall:(?:searchSkills|searchKnowledge|search|describe|execute|invoke|resume|status|cancel|keep|recall)|dashboard:(?:graph|list-tools|list-resources))(?![\w:-])/;

const IN_LONGER_TEXT = 'names a CodeCall or dashboard tool by its 1.x name: write it with "." (codecall.execute)';

/**
 * BC2-056: CodeCall's tools are `codecall.*` and the dashboard's `dashboard.*`. A string that is exactly a 1.x name
 * (`'codecall:execute'`, `"dashboard:graph"`, in TypeScript or JavaScript) gets the 2.0 name in the same quotes:
 * these names are FrontMCP's own and mean nothing else. A longer string or template that holds one, a prompt say, is
 * listed for a person to look at.
 */
export const pluginToolNames: AutoFix = {
  id: 'plugin-tool-names',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      // A literal can spell the `:` as an escape (`'codecall\u003aexecute'`), so only the plugin names filter files
      if (!text.includes('codecall') && !text.includes('dashboard')) continue;
      const { sourceFile } = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      const visit = (node: Node): void => {
        const edit = renameLiteral(context, sourceFile, file, node);
        if (edit) edits.push(edit);
        context.ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

/** The edit that renames a literal that is exactly a 1.x tool name; a longer string holding one is noted instead. */
function renameLiteral(
  context: AutoFixContext,
  sourceFile: SourceFile,
  file: string,
  node: Node,
): TextEdit | undefined {
  const text = literalText(context.ts, node);
  if (text === undefined) return undefined;
  const renamed = RENAMED_PLUGIN_TOOLS.get(text);
  if (renamed && (context.ts.isStringLiteral(node) || context.ts.isNoSubstitutionTemplateLiteral(node))) {
    const start = node.getStart(sourceFile);
    const quote = sourceFile.text[start];
    return { start, end: node.getEnd(), text: `${quote}${renamed}${quote}` };
  }
  if (RENAMED_TOOL_IN_TEXT.test(text)) context.note(file, lineOf(sourceFile, node), IN_LONGER_TEXT);
  return undefined;
}

/** The text of a string literal or of a part of a template, or undefined for any other node. */
function literalText(ts: TypeScript, node: Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return node.text;
  return undefined;
}
