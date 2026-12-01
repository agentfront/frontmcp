import type { ClassLikeDeclaration, Identifier, Node, ObjectLiteralExpression } from 'typescript';

import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  appendToLiteral,
  applyEdits,
  importedBindings,
  lineOf,
  literalPropertyNames,
  parseSource,
  referencesTo,
  TYPESCRIPT_FILE_PATTERN,
  unwrapParentheses,
  type ParsedSource,
  type TextEdit,
  type TypeScript,
} from './typescript';

const MODULES = ['@frontmcp/sdk', '@frontmcp/react'];

/**
 * BC-061: `DirectMcpServer.scope` is required. An object literal typed `DirectMcpServer`
 * (a test double) gets the stub the entry suggests; a class implementing it is reported.
 */
export const directMcpServerScope: AutoFix = {
  id: 'direct-mcp-server-scope',
  run(context: AutoFixContext): void {
    for (const file of context.sourceFiles) {
      if (!TYPESCRIPT_FILE_PATTERN.test(file)) continue;
      const text = context.read(file);
      if (!text.includes('DirectMcpServer')) continue;
      const parsed = parseSource(context.ts, file, text);
      const edits: TextEdit[] = [];
      for (const binding of importedBindings(context.ts, parsed.sourceFile, MODULES, 'DirectMcpServer')) {
        for (const reference of referencesTo(context.ts, parsed, binding)) {
          const edit = fixReference(context, parsed, file, binding, reference);
          if (edit) edits.push(edit);
        }
      }
      if (edits.length > 0) context.write(file, applyEdits(text, edits));
    }
  },
};

function fixReference(
  context: AutoFixContext,
  parsed: ParsedSource,
  file: string,
  binding: Identifier,
  reference: Identifier,
): TextEdit | undefined {
  const ts = context.ts;
  const implementedBy = implementingClass(ts, reference);
  if (implementedBy && !implementedBy.members.some((member) => member.name?.getText(parsed.sourceFile) === 'scope')) {
    context.note(
      file,
      lineOf(parsed.sourceFile, implementedBy),
      'a class implementing DirectMcpServer needs a `scope` member',
    );
    return undefined;
  }
  const literal = literalTypedBy(ts, reference);
  if (!literal) return undefined;
  const names = literalPropertyNames(ts, literal);
  if (!names) {
    context.note(
      file,
      lineOf(parsed.sourceFile, literal),
      'an object typed DirectMcpServer spreads another; give it a `scope` if that one has none',
    );
    return undefined;
  }
  if (names.has('scope')) return undefined;
  return appendToLiteral(parsed.sourceFile, literal, [`scope: {} as unknown as ${binding.text}['scope']`]);
}

/** `const x: DirectMcpServer = { ... }` and `({ ... }) satisfies DirectMcpServer`. */
function literalTypedBy(ts: TypeScript, reference: Identifier): ObjectLiteralExpression | undefined {
  const typeReference = reference.parent;
  if (!ts.isTypeReferenceNode(typeReference) || typeReference.typeArguments) return undefined;
  const owner = typeReference.parent;
  let value: Node | undefined;
  if (ts.isVariableDeclaration(owner) && owner.type === typeReference) value = owner.initializer;
  if (ts.isSatisfiesExpression(owner) && owner.type === typeReference) value = owner.expression;
  if (!value) return undefined;
  const unwrapped = unwrapParentheses(ts, value);
  return ts.isObjectLiteralExpression(unwrapped) ? unwrapped : undefined;
}

function implementingClass(ts: TypeScript, reference: Identifier): ClassLikeDeclaration | undefined {
  const heritageType = reference.parent;
  if (!ts.isExpressionWithTypeArguments(heritageType)) return undefined;
  const clause = heritageType.parent;
  if (!ts.isHeritageClause(clause) || clause.token !== ts.SyntaxKind.ImplementsKeyword) return undefined;
  return ts.isClassLike(clause.parent) ? clause.parent : undefined;
}
