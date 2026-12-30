/** How many `subscriptions/listen` streams one signed-in caller holds open on a server at a time. */
export const MAX_LISTEN_STREAMS = 500;

/** The open streams of each server's callers. */
const openStreams = new WeakMap<object, Map<string, number>>();

/**
 * Counts one more open stream of `caller`, and returns what stops counting it; undefined, and nothing counted, when
 * the caller holds `limit` already.
 */
export function countListenStream(scope: object, caller: string, limit = MAX_LISTEN_STREAMS): (() => void) | undefined {
  const open = openStreams.get(scope) ?? new Map<string, number>();
  openStreams.set(scope, open);
  const held = open.get(caller) ?? 0;
  if (held >= limit) return undefined;
  open.set(caller, held + 1);

  let counted = true;
  return () => {
    if (!counted) return;
    counted = false;
    const left = (open.get(caller) ?? 0) - 1;
    if (left > 0) open.set(caller, left);
    else open.delete(caller);
  };
}
