/** Reads the `*.manifest.json` of a fetched package and checks the fields `frontmcp install` acts on. */

import * as fs from 'fs';
import * as path from 'path';

import { z } from '@frontmcp/lazy-zod';

import { type ExecManifest } from '../build/exec/manifest';

const ADDON_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;
const ADDON_RANGE = /^[\w.+~^<>=|* -]+$/;
const ARCHIVE_SUFFIX = /\.(?:tgz|tar|tar\.gz)$/i;

/** Whether `spec` is a registry package as npm reads it: `name` or `name@range`, scoped or not. */
export function isRegistryAddonSpec(spec: string): boolean {
  const at = spec.indexOf('@', 1);
  const name = at > 0 ? spec.slice(0, at) : spec;
  if (!ADDON_NAME.test(name) || ARCHIVE_SUFFIX.test(name)) return false;
  if (at < 0) return true;
  const range = spec.slice(at + 1);
  return ADDON_RANGE.test(range) && !ARCHIVE_SUFFIX.test(range);
}

const addonSpecSchema = z
  .string()
  .max(256)
  .refine(isRegistryAddonSpec, { message: 'must be a registry package, "name" or "name@range"' });

export const installManifestSchema = z.looseObject({
  name: z.string(),
  bundle: z.string(),
  storage: z.looseObject({ type: z.enum(['sqlite', 'redis', 'none']) }),
  network: z.looseObject({ defaultPort: z.number().int() }).optional(),
  dependencies: z.looseObject({
    system: z.array(z.string()),
    nativeAddons: z.array(addonSpecSchema),
  }),
  setup: z
    .looseObject({ steps: z.array(z.looseObject({ id: z.string(), prompt: z.string(), env: z.string() })) })
    .optional(),
});

/** Parses and checks `file`; throws with every field that does not match. */
export function readInstallManifest(file: string): ExecManifest {
  const result = installManifestSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf-8')));
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid manifest ${path.basename(file)}:\n${issues}`);
  }
  return result.data as unknown as ExecManifest;
}
