import * as path from 'path';

import type {
  AsExpression,
  CallExpression,
  Node,
  NonNullExpression,
  ObjectLiteralExpression,
  ParenthesizedExpression,
  PropertyAssignment,
  SatisfiesExpression,
  ShorthandPropertyAssignment,
  SourceFile,
  TypeAssertion,
} from 'typescript';

import { DEPENDENCY_FIELDS, readManifest, stringifyManifest } from '../project';
import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  appendToLiteral,
  applyEdits,
  lineOf,
  literalPropertyNames,
  parseSource,
  referencesTo,
  unwrapParentheses,
  type ParsedSource,
  type TextEdit,
  type TypeScript,
} from './typescript';

const VERCEL_KV_VALUES = new Set(['vercel-kv', '@vercel/kv']);
const UPSTASH_PACKAGE = '@upstash/redis';
const UPSTASH_RANGE = '^1.34.0';
/** A Vercel KV store's own variables, which a store Vercel moved to Upstash keeps. */
const CONNECTION = [
  ['url', "url: process.env['KV_REST_API_URL']"],
  ['token', "token: process.env['KV_REST_API_TOKEN']"],
] as const;
const UNRECOGNISED =
  "Vercel KV config built elsewhere: use 'upstash' with url and token from KV_REST_API_URL and KV_REST_API_TOKEN";
const UNRESOLVED_LAYOUT =
  "Vercel KV config whose consumer is not in this file: a plugin's options take url and token beside type, a storage " +
  'config takes them in an upstash block; set them from KV_REST_API_URL and KV_REST_API_TOKEN';
/** A file that already names the Upstash store, as this fix writes it: a rerun after an interrupted write finds it. */
const UPSTASH_CONFIG = /['"]upstash['"]/;
/** The calls whose argument is a storage config, with its connection in an `upstash` block. */
const STORAGE_FACTORIES = new Set(['createStorage']);
/** How deep a config may be passed on through variables and spreads before the fix gives up on finding its consumer. */
const MAX_HOPS = 3;

type Layout = 'flat' | 'nested' | 'unresolved';

/**
 * BC2-052: Vercel KV storage is removed. `provider: 'vercel-kv'` and `type: 'vercel-kv'` become `'upstash'`, a
 * `vercelKv` block becomes `upstash`, and a config that read the KV_REST_API_* variables by default names them,
 * since Upstash reads UPSTASH_REDIS_REST_*. A package that depends on `@vercel/kv` gets `@upstash/redis` too.
 */
export const vercelKvToUpstash: AutoFix = {
  id: 'vercel-kv-to-upstash',
  run(context: AutoFixContext): void {
    const owners: string[] = [];
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (text.includes('vercel-kv') || text.includes('@vercel/kv') || text.includes('vercelKv')) {
        const edits = editsOf(context, file, parseSource(context.ts, file, text));
        if (edits.length > 0) {
          context.write(file, applyEdits(text, edits));
          owners.push(file);
          continue;
        }
      }
      if (UPSTASH_CONFIG.test(text)) owners.push(file);
    }
    addUpstashDependency(context, owners);
  },
};

function editsOf(context: AutoFixContext, file: string, parsed: ParsedSource): TextEdit[] {
  const ts = context.ts;
  const edits: TextEdit[] = [];
  const visit = (node: Node): void => {
    if (ts.isObjectLiteralExpression(node)) edits.push(...objectEdits(context, file, parsed, node));
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return edits;
}

function objectEdits(
  context: AutoFixContext,
  file: string,
  parsed: ParsedSource,
  literal: ObjectLiteralExpression,
): TextEdit[] {
  const ts = context.ts;
  const { sourceFile } = parsed;
  const provider = vercelKvValue(ts, propertyOf(ts, literal, 'provider'));
  const type = vercelKvValue(ts, propertyOf(ts, literal, 'type'));
  const block = blockOf(ts, literal);
  if (!provider && !type && !block) return [];

  const edits: TextEdit[] = [];
  for (const value of [provider, type]) {
    if (value) edits.push({ start: value.getStart(sourceFile) + 1, end: value.end - 1, text: 'upstash' });
  }
  if (block && ts.isShorthandPropertyAssignment(block)) {
    edits.push({ start: block.name.getStart(sourceFile), end: block.name.end, text: `upstash: ${block.name.text}` });
    context.note(file, lineOf(sourceFile, block), UNRECOGNISED);
    return edits;
  }
  if (block) {
    edits.push({ start: block.name.getStart(sourceFile), end: block.name.end, text: 'upstash' });
    const inner = unwrapParentheses(ts, block.initializer);
    if (ts.isObjectLiteralExpression(inner)) edits.push(...connectionEdits(context, file, sourceFile, inner));
    else context.note(file, lineOf(sourceFile, block), UNRECOGNISED);
    return edits;
  }
  const names = literalPropertyNames(ts, literal);
  const layout =
    provider !== undefined || names?.has('url') || names?.has('token') ? 'flat' : layoutOf(ts, parsed, literal);
  if (layout === 'flat') return [...edits, ...connectionEdits(context, file, sourceFile, literal)];
  if (layout === 'unresolved' || names === undefined) {
    context.note(file, lineOf(sourceFile, literal), layout === 'unresolved' ? UNRESOLVED_LAYOUT : UNRECOGNISED);
    return edits;
  }
  const upstash = `upstash: { ${CONNECTION.map(([, source]) => source).join(', ')} }`;
  return [...edits, appendToLiteral(sourceFile, literal, [upstash])];
}

/** The url and token a literal leaves to the KV_REST_API_* defaults, named. */
function connectionEdits(
  context: AutoFixContext,
  file: string,
  sourceFile: SourceFile,
  literal: ObjectLiteralExpression,
): TextEdit[] {
  const names = literalPropertyNames(context.ts, literal);
  if (!names) {
    context.note(file, lineOf(sourceFile, literal), UNRECOGNISED);
    return [];
  }
  const missing = CONNECTION.filter(([name]) => !names.has(name)).map(([, source]) => source);
  return missing.length > 0 ? [appendToLiteral(sourceFile, literal, missing)] : [];
}

/** The `vercelKv` block of a literal, written `vercelKv: {...}` or as the shorthand `vercelKv`. */
function blockOf(
  ts: TypeScript,
  literal: ObjectLiteralExpression,
): PropertyAssignment | ShorthandPropertyAssignment | undefined {
  return (
    propertyOf(ts, literal, 'vercelKv') ??
    literal.properties.find(
      (property): property is ShorthandPropertyAssignment =>
        ts.isShorthandPropertyAssignment(property) && property.name.text === 'vercelKv',
    )
  );
}

function propertyOf(ts: TypeScript, literal: ObjectLiteralExpression, name: string): PropertyAssignment | undefined {
  return literal.properties.find(
    (property): property is PropertyAssignment =>
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === name,
  );
}

function vercelKvValue(ts: TypeScript, property: PropertyAssignment | undefined): Node | undefined {
  if (!property) return undefined;
  let value = property.initializer;
  while (isWrapper(ts, value)) value = value.expression;
  return ts.isStringLiteralLike(value) && VERCEL_KV_VALUES.has(value.text) ? value : undefined;
}

/**
 * Where a config's url and token go, from what takes it: `flat` beside `type` in a plugin's options
 * (`RememberPlugin.init(...)`), `nested` in the `upstash` block of a storage config (a property of a larger config, or
 * `createStorage(...)`), and `unresolved` when this file does not show what takes it. A config held in a variable or
 * spread into another literal follows where that goes.
 */
function layoutOf(ts: TypeScript, parsed: ParsedSource, expression: Node, hops = 0): Layout {
  let node = expression;
  while (isWrapper(ts, node.parent)) node = node.parent;
  const parent = node.parent;
  if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node)) {
    return callLayout(ts, parent);
  }
  if (ts.isNewExpression(parent) && parent.arguments?.some((argument) => argument === node)) {
    return ts.isIdentifier(parent.expression) && parent.expression.text.endsWith('Plugin') ? 'flat' : 'unresolved';
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) return 'nested';
  if (hops >= MAX_HOPS) return 'unresolved';
  if (ts.isSpreadAssignment(parent)) return layoutOf(ts, parsed, parent.parent, hops + 1);
  if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
    const layouts = new Set(
      referencesTo(ts, parsed, parent.name).map((reference) => layoutOf(ts, parsed, reference, hops + 1)),
    );
    return layouts.size === 1 ? [...layouts][0] : 'unresolved';
  }
  return 'unresolved';
}

type Wrapper = ParenthesizedExpression | AsExpression | SatisfiesExpression | TypeAssertion | NonNullExpression;

function isWrapper(ts: TypeScript, node: Node): node is Wrapper {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

/** `RememberPlugin.init(...)` takes a plugin's flat options; `createStorage(...)` a storage config. */
function callLayout(ts: TypeScript, call: CallExpression): Layout {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'init') return 'flat';
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
  return STORAGE_FACTORIES.has(name) ? 'nested' : 'unresolved';
}

/**
 * The nearest package of each file this fix changed or that already names the Upstash store, when it depends on
 * `@vercel/kv`, gets `@upstash/redis` beside it: a rerun after an upgrade stopped between writes still adds it.
 */
function addUpstashDependency(context: AutoFixContext, files: string[]): void {
  const manifestDirs = context.manifests.map((manifest) => path.dirname(manifest));
  const owners = new Set(files.map((file) => nearestDirectory(file, manifestDirs)));
  for (const manifest of context.manifests) {
    if (!owners.has(path.dirname(manifest))) continue;
    const text = context.read(manifest);
    const json = readManifest(manifest, text);
    const field = DEPENDENCY_FIELDS.find((name) => '@vercel/kv' in (json[name] ?? {}));
    if (!field || DEPENDENCY_FIELDS.some((name) => UPSTASH_PACKAGE in (json[name] ?? {}))) continue;
    json[field] = { ...json[field], [UPSTASH_PACKAGE]: UPSTASH_RANGE };
    context.write(manifest, stringifyManifest(json, text));
  }
}

function nearestDirectory(file: string, directories: string[]): string | undefined {
  const containing = directories.filter((dir) => file.startsWith(dir + path.sep));
  return containing.sort((first, second) => second.length - first.length)[0];
}
