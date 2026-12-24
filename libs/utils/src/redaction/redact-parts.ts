/** What a redacted text, number or member value is replaced with. */
export const REDACTED = '[REDACTED]';
/** What stands in for an object or list that was not looked into: one below the depth limit, or one inside itself. */
const TRUNCATED = '[TRUNCATED]';

/** What a redaction does to the parts of a value. `leaf` and `name` return their argument where nothing is redacted. */
export interface PartsRedaction {
  leaf?(value: string | number): unknown;
  /** The name of a member. */
  name?(name: string): string;
  /** Whether the value of the member with this name is replaced whole. */
  hides?(name: string): boolean;
  /** Objects and lists this many levels down become `[TRUNCATED]`. */
  maxDepth?: number;
  /** Copies the plain objects and lists that hold nothing to redact too, so a later change to them doesn't show. */
  copies?: boolean;
  /** What is written for an object: by default its JSON form. */
  formOf?(value: object): unknown;
}

/** The objects a walk is in, and what it gave for each it finished, by depth where that is limited. */
interface Walk {
  holders: Set<object>;
  finished: Map<object, { redacted: unknown; held: boolean }>[];
}

/**
 * Redacts a value in the form `JSON.stringify()` writes: what an object's `toJSON()` returns, and the own members of a
 * class instance. A part that holds nothing to redact is returned as it is, so an instance or a `Date` stays one.
 */
export function redactParts(value: unknown, redaction: PartsRedaction): unknown {
  const { leaf, name: redactName, hides, maxDepth = Infinity, copies = false, formOf = jsonFormOf } = redaction;
  const written: Walk = { holders: new Set(), finished: [] };
  // The members of an instance with another form, which can hold what the form leaves out and a copy would show
  const unwritten: Walk = { holders: new Set(), finished: [] };
  let redactions = 0;

  // `toJSON()` runs once for each object, as in `JSON.stringify()`: it can give something else the next time
  const forms = new Map<object, unknown>();
  const writtenForm = (part: object): unknown => {
    if (forms.has(part)) return forms.get(part);
    const form = formOf(part);
    if (form !== part) forms.set(part, form);
    return form;
  };

  const changed = <T>(from: unknown, to: T): T => {
    if (from !== to) redactions++;
    return to;
  };

  const redact = (part: unknown, depth: number, walk: Walk, isForm = false): unknown => {
    if (typeof part === 'string' || typeof part === 'number') return leaf ? changed(part, leaf(part)) : part;
    if (typeof part !== 'object' || part === null || ArrayBuffer.isView(part)) return part;
    if (walk.holders.has(part) || (depth >= maxDepth && Object.keys(part).length > 0)) return changed(part, TRUNCATED);

    const finished = (walk.finished[maxDepth === Infinity ? 0 : depth] ??= new Map());
    const known = isForm ? undefined : finished.get(part);
    if (known) {
      if (known.held) redactions++;
      return known.redacted;
    }

    const redactionsBefore = redactions;
    walk.holders.add(part);
    const form = isForm ? part : writtenForm(part);
    let redacted: unknown;
    if (form === part || walk === unwritten) redacted = redactMembers(part, depth + 1, walk);
    else redact(part, depth, unwritten);
    if (form !== part) redacted = redact(form, depth, walk, true);
    walk.holders.delete(part);

    const held = redactions > redactionsBefore;
    if (!held && !(copies && isPlain(part))) redacted = part;
    if (!isForm) finished.set(part, { redacted, held });
    return redacted;
  };

  const redactMembers = (holder: object, depth: number, walk: Walk): object =>
    Array.isArray(holder)
      ? holder.map((item) => redact(item, depth, walk))
      : Object.fromEntries(
          Object.entries(holder).map(([name, member]) => [
            redactName ? changed(name, redactName(name)) : name,
            hides?.(name) ? changed(member, REDACTED) : redact(member, depth, walk),
          ]),
        );

  return redact(value, 0, written);
}

/** What `JSON.stringify()` writes for an object. One whose `toJSON()` throws is read by its members. */
export function jsonFormOf(value: object): unknown {
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON !== 'function') return value;
  try {
    return toJSON.call(value);
  } catch {
    return value;
  }
}

function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}
