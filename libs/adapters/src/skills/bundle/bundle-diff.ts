// file: plugins/plugin-skilled-openapi/src/bundle/bundle-diff.ts

import type { ResolvedBundle } from './bundle.types';

/** A service whose base URL is another in the new bundle. Each is given as its origin and path. */
export interface BundleServiceChange {
  id: string;
  /** Where the old bundle has the service; left out for a service it doesn't have. */
  from?: string;
  /** Where the new bundle has the service; left out for a service it doesn't have. */
  to?: string;
}

export interface BundleDiff {
  /** Skill ids added by the new bundle (not present in old). */
  addedSkillIds: string[];
  /** Skill ids removed (present in old, not in new). */
  removedSkillIds: string[];
  /** Skill ids whose content changed (registered in both, differing fields). */
  changedSkillIds: string[];
  /** Operation ids added. */
  addedOperationIds: string[];
  /** Operation ids removed. */
  removedOperationIds: string[];
  /** Operation ids whose descriptor changed. */
  changedOperationIds: string[];
  /** Services added, removed, or with another base URL. */
  changedServices?: BundleServiceChange[];
  /** The `authBindingRef` of each auth binding added, removed or changed. */
  changedAuthBindingRefs?: string[];
  /** True if the diff is structurally a no-op (same bundle id + same version + same content). */
  isNoOp: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A comparison of two parts of a bundle: whether they are the same JSON, in whatever order their keys are, for a bundle
 * of any size. Two parts found the same are not read again where a bundle uses them once more.
 */
function comparison(): (a: unknown, b: unknown) => boolean {
  const known = new WeakMap<object, WeakSet<object>>();
  const keysOf = (value: Record<string, unknown>) => Object.keys(value).filter((key) => value[key] !== undefined);
  const sameParts = (a: object, b: object): boolean => {
    if (Array.isArray(a) && Array.isArray(b)) {
      // (`findIndex` also asks for a gap, which is null in JSON)
      return a.length === b.length && a.findIndex((item, index) => !same(item ?? null, b[index] ?? null)) === -1;
    }
    if (!isRecord(a) || !isRecord(b)) return false;
    const keys = keysOf(a);
    return keys.length === keysOf(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
  };
  const same = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
    const sameAsA = known.get(a) ?? new WeakSet();
    if (sameAsA.has(b)) return true;
    if (!sameParts(a, b)) return false;
    known.set(a, sameAsA.add(b));
    return true;
  };
  return same;
}

/** Whether two bundles say the same, when and from what they were built included; their signatures may differ. */
export function isSameBundle(a: ResolvedBundle, b: ResolvedBundle): boolean {
  return comparison()({ ...a, integrity: undefined }, { ...b, integrity: undefined });
}

/** What a bundle says, without when and from what it was built and how it is signed. */
function contentOf({ generatedAt: _at, sourceDigest: _source, integrity: _signature, ...content }: ResolvedBundle) {
  return content;
}

/** The origin and path of a base URL. */
function addressOf(baseUrl: string): string {
  if (!URL.canParse(baseUrl)) return 'not a URL';
  const { origin, pathname } = new URL(baseUrl);
  return `${origin}${pathname}`;
}

/**
 * Compute the structural diff between two bundles.
 *
 * `oldBundle === undefined` means "no previous bundle" — every skill / op is
 * treated as added. Identity is by `id` for skills and by `operationId` for ops.
 */
export function diffBundles(oldBundle: ResolvedBundle | undefined, newBundle: ResolvedBundle): BundleDiff {
  const same = comparison();
  const oldSkills = new Map((oldBundle?.skills ?? []).map((s) => [s.id, s] as const));
  const newSkills = new Map(newBundle.skills.map((s) => [s.id, s] as const));

  const addedSkillIds: string[] = [];
  const removedSkillIds: string[] = [];
  const changedSkillIds: string[] = [];

  for (const [id, skill] of newSkills) {
    const prev = oldSkills.get(id);
    if (!prev) addedSkillIds.push(id);
    else if (!same(prev, skill)) changedSkillIds.push(id);
  }
  for (const id of oldSkills.keys()) {
    if (!newSkills.has(id)) removedSkillIds.push(id);
  }

  const oldOps = oldBundle?.operations ?? {};
  const newOps = newBundle.operations;

  const addedOperationIds: string[] = [];
  const removedOperationIds: string[] = [];
  const changedOperationIds: string[] = [];

  for (const [id, op] of Object.entries(newOps)) {
    const prev = oldOps[id];
    if (!prev) addedOperationIds.push(id);
    else if (!same(prev, op)) changedOperationIds.push(id);
  }
  for (const id of Object.keys(oldOps)) {
    if (!(id in newOps)) removedOperationIds.push(id);
  }

  const oldUrls = new Map(oldBundle?.services.map(({ id, baseUrl }) => [id, baseUrl]));
  const newUrls = new Map(newBundle.services.map(({ id, baseUrl }) => [id, baseUrl]));
  const changedServices = [...new Set([...oldUrls.keys(), ...newUrls.keys()])]
    .filter((id) => oldUrls.get(id) !== newUrls.get(id))
    .map((id): BundleServiceChange => {
      const [from, to] = [oldUrls.get(id), newUrls.get(id)];
      return { id, ...(from && { from: addressOf(from) }), ...(to && { to: addressOf(to) }) };
    });

  const oldBindings = oldBundle?.authBindings ?? {};
  const newBindings = newBundle.authBindings;
  const changedAuthBindingRefs = [...new Set([...Object.keys(oldBindings), ...Object.keys(newBindings)])].filter(
    (ref) => !same(oldBindings[ref], newBindings[ref]),
  );

  return {
    addedSkillIds,
    removedSkillIds,
    changedSkillIds,
    addedOperationIds,
    removedOperationIds,
    changedOperationIds,
    changedServices,
    changedAuthBindingRefs,
    isNoOp: !!oldBundle && same(contentOf(oldBundle), contentOf(newBundle)),
  };
}

/**
 * Render a one-line audit-friendly summary of a diff. It counts skills and operations, and names each service that
 * moved and each auth binding that changed.
 * Used by the bundle-swap log line that operators tail for rug-pull detection.
 */
export function formatDiffSummary(diff: BundleDiff): string {
  if (diff.isNoOp) return 'no-op';
  return [
    `+${diff.addedSkillIds.length}/-${diff.removedSkillIds.length}/~${diff.changedSkillIds.length} skills`,
    `+${diff.addedOperationIds.length}/-${diff.removedOperationIds.length}/~${diff.changedOperationIds.length} ops`,
    ...(diff.changedServices ?? []).map(({ id, from = 'none', to = 'none' }) =>
      from === to ? `service ${id}: ${to} (the rest of its base URL changed)` : `service ${id}: ${from} -> ${to}`,
    ),
    ...(diff.changedAuthBindingRefs ?? []).map((ref) => `auth binding ${JSON.stringify(ref)} changed`),
  ].join(', ');
}
