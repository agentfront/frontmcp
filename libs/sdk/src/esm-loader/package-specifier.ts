/**
 * @file package-specifier.ts
 * @description Parse npm package specifiers (e.g., '@scope/pkg@^1.0.0') and build esm.sh URLs.
 */

import { idFromString, trimBoth } from '@frontmcp/utils';

import { EsmInvalidSpecifierError } from '../errors/esm.errors';
import { findModuleSpecifiers } from './module-specifiers';

/**
 * Parsed representation of an npm package specifier.
 */
export interface ParsedPackageSpecifier {
  /** Scope portion, e.g. '@acme' (includes the @) */
  scope?: string;
  /** Package name without scope, e.g. 'mcp-tools' */
  name: string;
  /** Full package name, e.g. '@acme/mcp-tools' */
  fullName: string;
  /** Semver range or tag, e.g. '^1.0.0', 'latest' */
  range: string;
  /** Original input string */
  raw: string;
}

/**
 * Regex for parsing npm package specifiers.
 * Supports: @scope/name@range, @scope/name, name@range, name
 */
const PACKAGE_SPECIFIER_RE = /^(?:(@[a-z0-9-~][a-z0-9-._~]*)\/)?([a-z0-9-~][a-z0-9-._~]*)(?:@(.+))?$/;

/**
 * Parse an npm-style package specifier string into structured parts.
 *
 * @param spec - Package specifier string (e.g., '@acme/mcp-tools@^1.0.0')
 * @returns Parsed specifier with scope, name, range
 * @throws EsmInvalidSpecifierError if the specifier is empty or invalid
 *
 * @example
 * parsePackageSpecifier('@acme/mcp-tools@^1.0.0')
 * // { scope: '@acme', name: 'mcp-tools', fullName: '@acme/mcp-tools', range: '^1.0.0', raw: '@acme/mcp-tools@^1.0.0' }
 *
 * parsePackageSpecifier('my-tools')
 * // { scope: undefined, name: 'my-tools', fullName: 'my-tools', range: 'latest', raw: 'my-tools' }
 */
export function parsePackageSpecifier(spec: string): ParsedPackageSpecifier {
  const trimmed = spec.trim();
  const match = PACKAGE_SPECIFIER_RE.exec(trimmed);
  if (!match) {
    throw new EsmInvalidSpecifierError(trimmed);
  }

  const [, scope, name, range] = match;
  const fullName = scope ? `${scope}/${name}` : name;

  return {
    scope: scope || undefined,
    name,
    fullName,
    range: range || 'latest',
    raw: trimmed,
  };
}

/**
 * The namespace an `App.esm()` app gets when it sets neither `namespace` nor `name`: the package name without its
 * scope, limited to the characters the MCP spec allows in a tool name (`A-Z a-z 0-9 _ - .`). Any other run of
 * characters becomes `-`. `@acme/status-tools` gives `status-tools`.
 *
 * @param parsed - The parsed package specifier
 * @returns The default namespace, never empty
 */
export function defaultEsmNamespace(parsed: Pick<ParsedPackageSpecifier, 'name' | 'fullName'>): string {
  const cleaned = trimBoth(parsed.name.replace(/[^A-Za-z0-9_.-]+/g, '-'), '-');
  return cleaned || idFromString(parsed.fullName) || 'esm';
}

/**
 * Check whether a string looks like a package specifier (starts with @ or contains alphanumeric).
 * Used by normalize functions to distinguish package strings from other string inputs.
 */
export function isPackageSpecifier(value: string): boolean {
  return PACKAGE_SPECIFIER_RE.test(value.trim());
}

/**
 * Default esm.sh CDN base URL.
 */
export const ESM_SH_BASE_URL = 'https://esm.sh';

/**
 * Build an esm.sh CDN URL for a given package specifier.
 *
 * @param spec - Parsed package specifier
 * @param resolvedVersion - Concrete version to pin to (overrides range)
 * @param options - Additional URL options
 * @returns Full esm.sh URL for dynamic import
 *
 * @example
 * buildEsmShUrl(parsePackageSpecifier('@acme/tools@^1.0.0'), '1.2.3')
 * // 'https://esm.sh/@acme/tools@1.2.3?bundle'
 */
export function buildEsmShUrl(
  spec: ParsedPackageSpecifier,
  resolvedVersion?: string,
  options?: { baseUrl?: string; bundle?: boolean; external?: string[] },
): string {
  const base = options?.baseUrl ?? ESM_SH_BASE_URL;
  const version = resolvedVersion ?? spec.range;
  const query: string[] = [];
  if (options?.bundle !== false) query.push('bundle');
  if (options?.external?.length) query.push(`external=${[...options.external].sort().join(',')}`);

  const url = `${base}/${spec.fullName}@${version}`;
  return query.length > 0 ? `${url}?${query.join('&')}` : url;
}

/** The packages an import map remaps: esm.sh leaves their imports bare (`external`) so they can be rewritten. */
export function importMapPackages(importMap: Record<string, string>): string[] {
  return [...new Set(Object.keys(importMap).map((specifier) => specifier.replace(/\/$/, '')))];
}

/**
 * Rewrites the import specifiers of `bundle` that `importMap` names, with import-map semantics:
 * a key matches its exact specifier, and a key ending in `/` also matches every specifier under it,
 * the longest such key winning. Only real import and re-export specifiers change, never text in
 * strings, comments or templates.
 */
export function applyImportMap(bundle: string, importMap: Record<string, string>): string {
  const prefixEntries = Object.entries(importMap)
    .filter(([key]) => key.endsWith('/'))
    .sort(([left], [right]) => right.length - left.length);
  if (Object.keys(importMap).length === 0) return bundle;
  const remap = (specifier: string): string => {
    const exact = importMap[specifier];
    if (exact !== undefined) return exact;
    const prefix = prefixEntries.find(([key]) => specifier.startsWith(key));
    return prefix ? `${prefix[1]}${specifier.slice(prefix[0].length)}` : specifier;
  };
  let rewritten = '';
  let copiedUpTo = 0;
  for (const range of findModuleSpecifiers(bundle)) {
    const target = remap(range.specifier);
    if (target === range.specifier) continue;
    rewritten += bundle.slice(copiedUpTo, range.start) + target;
    copiedUpTo = range.end;
  }
  return rewritten + bundle.slice(copiedUpTo);
}
