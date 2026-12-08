import type { CallExpression, Expression, Identifier } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  appendToLiteral,
  applyEdits,
  importedBindings,
  lineOf,
  literalPropertyNames,
  parseSource,
  referencesTo,
  unwrapParentheses,
  type ParsedSource,
  type TextEdit,
  type TypeScript,
} from './typescript';

const MODULES = ['@frontmcp/sdk'];
const UNRECOGNISED_SPECIFIER =
  'App.esm() with a package specifier built at runtime: set `namespace` to the package name to keep 1.x tool names';
const UNRECOGNISED_OPTIONS =
  'App.esm() options built elsewhere: set `namespace` to the package name there to keep 1.x tool names';

/**
 * BC2-044: without a `namespace` or `name`, an `App.esm()` app is named after its unscoped package name in 2.0
 * (`status-tools`), not its full name (`@acme/status-tools`). Each such call gets `namespace: '<full package name>'`,
 * which keeps its tool, resource and prompt name prefixes and its app id as they were. A standalone app's path is
 * taken from the id once a namespace is set, so those calls are also noted.
 */
export const esmAppNamespace: AutoFix = {
  id: 'esm-app-namespace',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('.esm(')) continue;
      const parsed = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of importedBindings(context.ts, parsed.sourceFile, MODULES, 'App')) {
        for (const reference of referencesTo(context.ts, parsed, binding)) {
          const call = esmCallOf(context.ts, reference);
          if (!call) continue;
          const edit = pinNamespace(context, parsed, file, call);
          if (edit) edits.push(edit);
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

/** `App.esm(...)`, where `reference` is the `App`. */
function esmCallOf(ts: TypeScript, reference: Identifier): CallExpression | undefined {
  const access = reference.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== reference || access.name.text !== 'esm') {
    return undefined;
  }
  const call = access.parent;
  return ts.isCallExpression(call) && call.expression === access ? call : undefined;
}

function pinNamespace(
  context: AutoFixContext,
  parsed: ParsedSource,
  file: string,
  call: CallExpression,
): TextEdit | undefined {
  const ts = context.ts;
  const [specifier, options] = call.arguments;
  if (!specifier) return undefined;
  const packageName = packageNameOf(ts, specifier);
  if (!packageName || call.arguments.some((argument) => ts.isSpreadElement(argument))) {
    context.note(file, lineOf(parsed.sourceFile, call), UNRECOGNISED_SPECIFIER);
    return undefined;
  }
  const namespace = `namespace: '${packageName}'`;
  if (!options) {
    return { start: specifier.end, end: specifier.end, text: `, { ${namespace} }` };
  }
  const literal = unwrapParentheses(ts, options);
  if (!ts.isObjectLiteralExpression(literal)) {
    context.note(file, lineOf(parsed.sourceFile, call), UNRECOGNISED_OPTIONS);
    return undefined;
  }
  const names = literalPropertyNames(ts, literal);
  if (!names) {
    context.note(file, lineOf(parsed.sourceFile, call), UNRECOGNISED_OPTIONS);
    return undefined;
  }
  // A `name` is the namespace and the id when no `namespace` is set, in 1.x and 2.0 alike
  if (names.has('namespace') || names.has('name')) return undefined;
  if (names.has('standalone')) {
    context.note(
      file,
      lineOf(parsed.sourceFile, call),
      `a standalone App.esm() is served at /${packageName} in 1.x; with the namespace added it is served at /<namespace as an id>. Set name: '${packageName}' instead of the namespace to keep the path`,
    );
  }
  return appendToLiteral(parsed.sourceFile, literal, [namespace]);
}

/** The package name of a literal specifier, without its version: `'@acme/tools@^1'` gives `@acme/tools`. */
function packageNameOf(ts: TypeScript, specifier: Expression): string | undefined {
  if (!ts.isStringLiteral(specifier) && !ts.isNoSubstitutionTemplateLiteral(specifier)) return undefined;
  const text = specifier.text.trim();
  const versionAt = text.indexOf('@', text.startsWith('@') ? 1 : 0);
  const name = versionAt === -1 ? text : text.slice(0, versionAt);
  return name.length > 0 && !name.includes("'") && !name.includes('\\') ? name : undefined;
}
