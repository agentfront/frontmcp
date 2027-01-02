import { searchFor, type SecretSearch } from './secret-search';
import { redactWith } from './secret-values';

/** How long in ms one turn of the event loop goes on, at most and by the clock that is read now and then. */
const TURN_MS = 20;

/** After how much work the clock is read: characters, where a value counts as some. */
const WORK_PER_LOOK = 2 ** 16;
const WORK_PER_VALUE = 16;

/** How much of a text is searched between two looks at the clock. */
const PIECE = 2 ** 16;

/** What the walk found for an object it is still in. */
const OPEN = Symbol('open');
const TRUNCATED = '[TRUNCATED]';

/** An object or a list the walk is in. */
interface Holder {
  source: Record<string, unknown> | unknown[];
  /** The names of an object's members. */
  names?: string[];
  length: number;
  at: number;
  /** The list with what became of its items, once one became another. */
  list?: unknown[];
  /** The members of an object that became another one, by their place. */
  changes?: Map<number, { name: string; value: unknown }>;
  /** The object's copy while it is being filled, when a member became another one. */
  copy?: Record<string, unknown>;
  /** Whether it holds an object, so the walk remembers it: another one can hold it too, or it can hold itself. */
  isKept: boolean;
}

/** The turns of the event loop a long piece of work takes, which lets others have theirs in between. */
class Turns {
  private work = 0;
  private started = performance.now();

  /** Counts some work. Returns whether to wait for {@link next}. */
  isOver(work: number): boolean {
    this.work += work;
    if (this.work < WORK_PER_LOOK) return false;
    this.work = 0;
    return performance.now() - this.started >= TURN_MS;
  }

  async next(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (typeof setImmediate === 'function') setImmediate(resolve);
      else setTimeout(resolve, 0);
    });
    this.started = performance.now();
  }
}

/**
 * {@link redactSecrets} for a value of any size, such as an answer of several megabytes: it gives the event loop back
 * every 20 ms, and the few more that the piece of a text or a name takes which it is in. An instance of a class, which
 * an answer that was read from JSON has none of, is redacted in one go.
 */
export async function redactSecretsInTurns(value: unknown, secrets: readonly string[]): Promise<unknown> {
  const search = searchFor(secrets);
  if (!search) return value;
  const turns = new Turns();
  if (typeof value === 'string') return redactText(value, search, turns);
  return isHolder(value) ? walk(value, search, turns) : redactOther(value, search);
}

async function walk(root: Holder['source'], search: SecretSearch, turns: Turns): Promise<unknown> {
  const finished = new Map<object, unknown>();
  const holders = [holderOf(root)];
  for (;;) {
    const holder = holders[holders.length - 1];
    if (turns.isOver(WORK_PER_VALUE)) await turns.next();

    if (holder.copy) {
      if (holder.at < holder.length) {
        copyMember(holder, holder.copy);
        continue;
      }
    } else if (holder.at < holder.length) {
      const at = holder.at++;
      const name = holder.names?.[at] ?? '';
      const member = holder.names ? (holder.source as Record<string, unknown>)[name] : (holder.source as unknown[])[at];
      if (turns.isOver(name.length)) await turns.next();
      const shownName = name.length <= PIECE ? search.redact(name) : await redactText(name, search, turns);
      if (shownName !== name) change(holder, at, shownName, member);

      if (typeof member === 'string') {
        if (member.length < search.shortest) continue;
        const isShort = member.length <= PIECE;
        if (isShort && turns.isOver(member.length)) await turns.next();
        const shown = isShort ? search.redact(member) : await redactText(member, search, turns);
        if (shown !== member) change(holder, at, shownName, shown);
        continue;
      }
      if (typeof member !== 'object' || member === null) {
        const shown = redactOther(member, search);
        if (shown !== member) change(holder, at, shownName, shown);
        continue;
      }
      if (!holder.isKept) {
        holder.isKept = true;
        finished.set(holder.source, OPEN);
      }
      const known = finished.get(member);
      if (known === undefined && isHolder(member)) {
        holders.push(holderOf(member));
        continue;
      }
      const shown = known === OPEN ? TRUNCATED : (known ?? redactOther(member, search));
      if (shown !== member) change(holder, at, shownName, shown);
      continue;
    } else if (holder.changes) {
      holder.copy = {};
      holder.at = 0;
      continue;
    }

    holders.pop();
    const shown = holder.copy ?? holder.list ?? holder.source;
    if (holder.isKept) finished.set(holder.source, shown);
    const outer = holders[holders.length - 1];
    if (!outer) return shown;
    if (shown !== holder.source) {
      const at = outer.at - 1;
      change(outer, at, outer.changes?.get(at)?.name ?? outer.names?.[at] ?? '', shown);
    }
  }
}

function holderOf(source: Holder['source']): Holder {
  const names = Array.isArray(source) ? undefined : Object.keys(source);
  return { source, names, length: names?.length ?? (source as unknown[]).length, at: 0, isKept: false };
}

function change(holder: Holder, at: number, name: string, value: unknown): void {
  if (holder.names) (holder.changes ??= new Map()).set(at, { name, value });
  else (holder.list ??= (holder.source as unknown[]).slice())[at] = value;
}

/** Copies the next member. */
function copyMember(holder: Holder, copy: Record<string, unknown>): void {
  const { source, names = [], changes } = holder;
  const at = holder.at++;
  const changed = changes?.get(at);
  const name = changed?.name ?? names[at];
  const value = changed ? changed.value : (source as Record<string, unknown>)[names[at]];
  // An assignment to this name would set the prototype
  if (name === '__proto__') {
    Object.defineProperty(copy, name, { value, enumerable: true, configurable: true, writable: true });
  } else copy[name] = value;
}

/** Whether the value is a list or an object that JSON writes by its members, and not by a `toJSON()`. */
function isHolder(value: unknown): value is Holder['source'] {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return false;
  return typeof (value as { toJSON?: unknown }).toJSON !== 'function';
}

/** A number, a value that is no text, or an instance of a class. */
function redactOther(value: unknown, search: SecretSearch): unknown {
  if (typeof value === 'number') {
    if (!search.inNumbers) return value;
    const text = String(value);
    const shown = search.redact(text);
    return shown === text ? value : shown;
  }
  if (typeof value !== 'object' || value === null) return value;
  return redactWith(search, value);
}

async function redactText(text: string, search: SecretSearch, turns: Turns): Promise<string> {
  if (text.length <= PIECE) return search.redact(text);
  const place = search.newPlace();
  while (place.position < text.length) {
    search.advance(text, place, Math.min(place.position + PIECE, text.length));
    search.write(text, place);
    if (turns.isOver(PIECE)) await turns.next();
  }
  return search.finish(text, place);
}
