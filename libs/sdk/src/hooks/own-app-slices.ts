import type { FlowName, HookEntry, HookMetadata, ListHookSlice, ScopeEntry } from '../common';
import { sourceMetadataOf } from './hooks.utils';

/** The state a list flow's hooks read and write. */
interface SliceState {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
}

/**
 * Whether a hook of a list flow runs on its own app's items only: a hook of a plugin installed on an app (or an agent),
 * unless it is marked `appliesTo: 'all-apps'`. An `Around` hook wraps the stage itself, so it sees the whole list.
 */
export function runsOnOwnSlice(metadata: HookMetadata): boolean {
  const kind = metadata.owner?.kind;
  return (kind === 'app' || kind === 'agent') && metadata.appliesTo !== 'all-apps' && metadata.type !== 'around';
}

/**
 * Run an app's list hook on the items it applies to: those whose owner the hook would run for in a call about that
 * entry (its own app, with `'uncovered-apps'` the apps no instance of it covers, and the entries no app owns, which
 * every hook judges when they are served). The rest of the list is set
 * aside while it runs; afterwards the hook's items take the places of the items it was given, in its order, so the
 * other apps' items and the list's order stay as they were. An item it added goes after the last of them.
 */
export async function runOnOwnSlice<T>(
  state: SliceState,
  scope: ScopeEntry,
  flow: FlowName,
  slices: readonly ListHookSlice[],
  metadata: HookMetadata,
  run: () => Promise<T>,
): Promise<T> {
  const source = sourceMetadataOf(metadata);
  const isRunning = (hook: HookEntry) => hook.metadata === source;
  // An update of its ESM package took it from the registry during this run: it still has its own app's items to judge
  const isReplaced = !scope.hooks.getHooks().some(isRunning);
  const isLeftWith = (ownerId: string | undefined) =>
    isReplaced && (source.owner?.id === ownerId || source.appliesTo === 'uncovered-apps');
  // An entry no app owns is judged by every hook when it is served, so every hook sees it in the list too
  const runsFor = new Map<string | undefined, boolean>();
  const applies = (ownerId: string | undefined): boolean => {
    let found = runsFor.get(ownerId);
    if (found === undefined) {
      found = scope.hooks.getFlowHooksForOwner(flow, ownerId).some(isRunning) || isLeftWith(ownerId);
      runsFor.set(ownerId, found);
    }
    return found;
  };

  const taken: Array<{ key: string; full: unknown[]; given: boolean[] }> = [];
  for (const { key, ownerOf } of slices) {
    const full = state.get(key);
    if (!Array.isArray(full)) continue;
    const given = full.map((item) => applies(ownerOf(item, scope)));
    taken.push({ key, full, given });
    state.set(
      key,
      full.filter((_item, index) => given[index]),
    );
  }
  try {
    return await run();
  } finally {
    for (const { key, full, given } of taken) state.set(key, putBack(full, given, state.get(key)));
  }
}

/** `full` with the items `given` marks replaced, in their places, by what the hook left (`after`). */
function putBack(full: readonly unknown[], given: readonly boolean[], after: unknown): unknown[] {
  const left = Array.isArray(after) ? after : [];
  const merged: unknown[] = [];
  let next = 0;
  let lastSlot = -1;
  full.forEach((item, index) => {
    if (!given[index]) {
      merged.push(item);
      return;
    }
    if (next < left.length) merged.push(left[next++]);
    lastSlot = merged.length;
  });
  const added = left.slice(next);
  if (added.length > 0) merged.splice(lastSlot === -1 ? merged.length : lastSlot, 0, ...added);
  return merged;
}

/** The slices of a list flow: each of `keys` holds items whose owner `ownerOf` finds. */
export function listHookSlicesOf(keys: readonly string[], ownerOf: ListHookSlice['ownerOf']): readonly ListHookSlice[] {
  return keys.map((key) => ({ key, ownerOf }));
}
