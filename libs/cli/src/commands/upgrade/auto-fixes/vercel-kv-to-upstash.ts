import * as path from 'path';

import type { CallExpression, Node, ObjectLiteralExpression, PropertyAssignment, SourceFile } from 'typescript';

import { DEPENDENCY_FIELDS, readManifest, stringifyManifest } from '../project';
import type { AutoFix, AutoFixContext } from './auto-fix';
import {
  appendToLiteral,
  applyEdits,
  lineOf,
  literalPropertyNames,
  parseSource,
  unwrapParentheses,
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

/**
 * BC2-052: Vercel KV storage is removed. `provider: 'vercel-kv'` and `type: 'vercel-kv'` become `'upstash'`, a
 * `vercelKv` block becomes `upstash`, and a config that read the KV_REST_API_* variables by default names them,
 * since Upstash reads UPSTASH_REDIS_REST_*. A package that depends on `@vercel/kv` gets `@upstash/redis` too.
 */
export const vercelKvToUpstash: AutoFix = {
  id: 'vercel-kv-to-upstash',
  run(context: AutoFixContext): void {
    const changedFiles: string[] = [];
    for (const file of context.sourceFiles) {
      const text = context.read(file);
      if (!text.includes('vercel-kv') && !text.includes('@vercel/kv') && !text.includes('vercelKv')) continue;
      const { sourceFile } = parseSource(context.ts, file, text);
      const edits = editsOf(context, file, sourceFile);
      if (edits.length === 0) continue;
      context.write(file, applyEdits(text, edits));
      changedFiles.push(file);
    }
    addUpstashDependency(context, changedFiles);
  },
};

function editsOf(context: AutoFixContext, file: string, sourceFile: SourceFile): TextEdit[] {
  const ts = context.ts;
  const edits: TextEdit[] = [];
  const visit = (node: Node): void => {
    if (ts.isObjectLiteralExpression(node)) edits.push(...objectEdits(context, file, sourceFile, node));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edits;
}

function objectEdits(
  context: AutoFixContext,
  file: string,
  sourceFile: SourceFile,
  literal: ObjectLiteralExpression,
): TextEdit[] {
  const ts = context.ts;
  const provider = vercelKvValue(ts, propertyOf(ts, literal, 'provider'));
  const type = vercelKvValue(ts, propertyOf(ts, literal, 'type'));
  const block = propertyOf(ts, literal, 'vercelKv');
  if (!provider && !type && !block) return [];

  const edits: TextEdit[] = [];
  for (const value of [provider, type]) {
    if (value) edits.push({ start: value.getStart(sourceFile) + 1, end: value.end - 1, text: 'upstash' });
  }
  if (block) {
    edits.push({ start: block.name.getStart(sourceFile), end: block.name.end, text: 'upstash' });
    const inner = unwrapParentheses(ts, block.initializer);
    if (ts.isObjectLiteralExpression(inner)) edits.push(...connectionEdits(context, file, sourceFile, inner));
    else context.note(file, lineOf(sourceFile, block), UNRECOGNISED);
    return edits;
  }
  const names = literalPropertyNames(ts, literal);
  const flat = provider !== undefined || names?.has('url') || names?.has('token') || isPluginInit(ts, literal);
  if (flat) return [...edits, ...connectionEdits(context, file, sourceFile, literal)];
  if (names === undefined) {
    context.note(file, lineOf(sourceFile, literal), UNRECOGNISED);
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
  const value = unwrapParentheses(ts, property.initializer);
  return ts.isStringLiteralLike(value) && VERCEL_KV_VALUES.has(value.text) ? value : undefined;
}

/** `RememberPlugin.init({ type: 'vercel-kv' })`: a plugin's options take url and token beside `type`. */
function isPluginInit(ts: TypeScript, literal: ObjectLiteralExpression): boolean {
  const call = literal.parent as CallExpression | undefined;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  return call.expression.name.text === 'init';
}

/** The nearest package of each changed file, when it depends on `@vercel/kv`, gets `@upstash/redis` beside it. */
function addUpstashDependency(context: AutoFixContext, changedFiles: string[]): void {
  const manifestDirs = context.manifests.map((manifest) => path.dirname(manifest));
  const owners = new Set(changedFiles.map((file) => nearestDirectory(file, manifestDirs)));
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
