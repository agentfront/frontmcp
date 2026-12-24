/** How many `subscriptions/listen` streams one caller holds open on a server at a time. */
export const MAX_LISTEN_STREAMS = 500;

/** The open streams of each server's callers. */
const openStreams = new WeakMap<object, Map<string, number>>();

/**
 * Counts one more open stream of `caller`, and returns what stops counting it; undefined, and nothing counted, when
 * the caller holds {@link MAX_LISTEN_STREAMS} already.
 */
export function countListenStream(scope: object, caller: string): (() => void) | undefined {
  const open = openStreams.get(scope) ?? new Map<string, number>();
  openStreams.set(scope, open);
  const held = open.get(caller) ?? 0;
  if (held >= MAX_LISTEN_STREAMS) return undefined;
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
