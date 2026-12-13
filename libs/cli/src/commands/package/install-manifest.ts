/** Reads the `*.manifest.json` of a fetched package and checks the fields `frontmcp install` acts on. */

import * as path from 'path';

import { z } from '@frontmcp/lazy-zod';
import { readFile } from '@frontmcp/utils';

import { type ExecManifest } from '../build/exec/manifest';

const ADDON_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;
const ARCHIVE_SUFFIX = /\.(?:tgz|tar|tar\.gz)$/i;
/**
 * A dist-tag such as `latest`, `next` or `beta.1`: npm reads a name that starts with a digit or `v` and a digit as a
 * version, and one that starts with `.` as a directory.
 */
const DIST_TAG = /^(?![0-9]|v[0-9]|\.)[\w.-]+$/;
/**
 * What npm (npm-package-arg) reads as a directory, a file, a URL, a git repository or an alias rather than a registry
 * range or tag: a part that starts with `.`, or that has a `/`, a backslash or a `:` (`~/dir`, `/dir`, `C:dir`, `file:`,
 * `npm:`, `github:`). No range or tag has any of them.
 */
const NPM_NON_REGISTRY_PART = /^\.|[/\\:]/;
/** A version, maybe partial (`1`, `1.2`, `1.x`, `*`), with its prerelease and build parts. */
const PARTIAL_VERSION =
  /^=?v?(?:[xX*]|0|[1-9]\d*)(?:\.(?:[xX*]|0|[1-9]\d*)(?:\.(?:[xX*]|0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?)?$/;
const COMPARATOR_OPERATOR = /^(?:<=|>=|<|>|=|~>|~|\^)/;

/** Whether `comparator` is a version with an optional operator: `1.2.3`, `>=1`, `<2.0.0-0`, `~1.2`, `^1`. */
function isComparator(comparator: string): boolean {
  return PARTIAL_VERSION.test(comparator.replace(COMPARATOR_OPERATOR, ''));
}

/** Whether `range` is one `||` alternative of a semver range: a hyphen range, or comparators split by spaces. */
function isRangeAlternative(range: string): boolean {
  const words = range.split(' ').filter(Boolean);
  if (words.length === 0) return false;
  if (words.length === 3 && words[1] === '-') return PARTIAL_VERSION.test(words[0]) && PARTIAL_VERSION.test(words[2]);
  const comparators: string[] = [];
  for (let index = 0; index < words.length; index++) {
    // `>= 1.2.3` is one comparator, as in semver.
    const operatorOnly = COMPARATOR_OPERATOR.test(words[index]) && words[index].replace(COMPARATOR_OPERATOR, '') === '';
    comparators.push(operatorOnly && index + 1 < words.length ? words[index] + words[++index] : words[index]);
  }
  return comparators.every(isComparator);
}

/** Whether `range` is a semver range as npm reads it, such as `^1`, `>=1 <3` or `^1 || ^2`. */
export function isSemverRange(range: string): boolean {
  return range.split('||').every(isRangeAlternative);
}

/** Whether `range`, the part of a spec after `@`, is a semver range or a dist-tag that npm looks up in the registry. */
export function isRegistryRange(range: string): boolean {
  if (ARCHIVE_SUFFIX.test(range) || NPM_NON_REGISTRY_PART.test(range)) return false;
  return isSemverRange(range) || DIST_TAG.test(range);
}

/** Whether `spec` is a registry package as npm reads it: `name`, `name@range` or `name@tag`, scoped or not. */
export function isRegistryAddonSpec(spec: string): boolean {
  const at = spec.indexOf('@', 1);
  const name = at > 0 ? spec.slice(0, at) : spec;
  if (!ADDON_NAME.test(name) || ARCHIVE_SUFFIX.test(name)) return false;
  return at < 0 || isRegistryRange(spec.slice(at + 1));
}

const addonSpecSchema = z
  .string()
  .max(256)
  .refine(isRegistryAddonSpec, { message: 'must be a registry package, "name", "name@range" or "name@tag"' });

const setupStepSchema = z.looseObject({
  id: z.string(),
  prompt: z.string(),
  env: z.string(),
  jsonSchema: z.looseObject({}),
});

export const installManifestSchema = z.looseObject({
  name: z.string(),
  bundle: z.string(),
  storage: z.looseObject({ type: z.enum(['sqlite', 'redis', 'none']) }),
  network: z.looseObject({ defaultPort: z.number().int() }).optional(),
  dependencies: z.looseObject({
    system: z.array(z.string()),
    nativeAddons: z.array(addonSpecSchema),
  }),
  setup: z.looseObject({ steps: z.array(setupStepSchema) }).optional(),
});

/** Parses and checks `file`; throws with every field that does not match. */
export async function readInstallManifest(file: string): Promise<ExecManifest> {
  const result = installManifestSchema.safeParse(JSON.parse(await readFile(file)));
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid manifest ${path.basename(file)}:\n${issues}`);
  }
  return result.data as unknown as ExecManifest;
}
