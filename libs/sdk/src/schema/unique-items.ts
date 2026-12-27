import { mapSchemasForAjv, runNow } from './schema-reads';

/** Two equal items of a list, as Ajv names them: the last one that equals an earlier one, and the nearest of those. */
interface EqualItems {
  i: number;
  j: number;
}

interface OwnCheck {
  (list: unknown[]): boolean;
  errors?: { params: object }[] | null;
}

interface Engine {
  compile(schema: object): OwnCheck;
}

const KEYWORD = 'frontmcp:uniqueItems';

const checks = new WeakMap<Engine, OwnCheck>();

/** The keyword for an Ajv instance that compiles the schemas of {@link withOwnUniqueItems}. */
export const UNIQUE_ITEMS_KEYWORD = {
  keyword: KEYWORD,
  type: 'array',
  before: 'uniqueItems',
  compile(_isUnique: unknown, _schema: unknown, { self }: { self: Engine }): OwnCheck {
    // One for all schemas: what Ajv writes for each function that it is given grows with those before it
    const made = checks.get(self);
    if (made) return made;
    // A value that JSON cannot hold, such as a date, is for Ajv to compare
    let compiled: OwnCheck | undefined;
    const equalForAjv = (list: unknown[]) => {
      const check = (compiled ??= self.compile({ uniqueItems: true }));
      return check(list) ? undefined : (check.errors?.[0]?.params as EqualItems);
    };
    const check: OwnCheck = (list) => {
      if (list.length < 2) return true;
      const run = runNow();
      const known = (run && knownIn.get(run)) ?? new KnownValues();
      if (run) knownIn.set(run, known);
      const equal = known.addTexts(list) ? known.equalItemsOf(list) : equalForAjv(list);
      if (!equal) return true;
      const { i, j } = equal;
      const message = `must NOT have duplicate items (items ## ${j} and ${i} are identical)`;
      check.errors = [{ keyword: 'uniqueItems', params: { i, j }, message } as { params: object }];
      return false;
    };
    checks.set(self, check);
    return check;
  },
};

/** What {@link UNIQUE_ITEMS_KEYWORD} knows in one run of a check, in which several schemas can read the same list. */
const knownIn = new WeakMap<object, KnownValues>();

/** A copy of `schema` that finds equal items with {@link UNIQUE_ITEMS_KEYWORD}, for lists that can hold objects or lists. */
export function withOwnUniqueItems(schema: unknown): unknown {
  if (!JSON.stringify(schema)?.includes('"uniqueItems":true')) return schema;
  return mapSchemasForAjv(schema, ({ uniqueItems, ...rest }) => {
    if (uniqueItems === undefined) return rest;
    return uniqueItems === true && !hasPlainItems(rest['items'])
      ? { ...rest, [KEYWORD]: true }
      : { ...rest, uniqueItems };
  });
}

/** Whether a schema says that the items are neither objects nor lists: those are compared as Ajv does. */
function hasPlainItems(items: unknown): boolean {
  const type = typeof items === 'object' && items !== null && 'type' in items ? items.type : [];
  const types = Array.isArray(type) ? type : [type];
  return types.length > 0 && types.every((name) => typeof name === 'string' && name !== 'object' && name !== 'array');
}

/** Values with a text for each: equal ones have the same, whatever the order of their names. */
class KnownValues {
  /** Objects and lists by their text, and the short text that stands for it in the ones that hold them */
  private readonly shorts = new Map<string, string>();
  private readonly texts = new Map<object, string>();
  private readonly equalItems = new Map<unknown[], EqualItems | undefined>();

  equalItemsOf(list: unknown[]): EqualItems | undefined {
    if (this.equalItems.has(list)) return this.equalItems.get(list);
    const lastAt = new Map<string | undefined, number>();
    let equal: EqualItems | undefined;
    list.forEach((item, i) => {
      const text = this.textOf(item);
      const j = lastAt.get(text);
      if (j !== undefined) equal = { i, j };
      lastAt.set(text, i);
    });
    this.equalItems.set(list, equal);
    return equal;
  }

  /** Gives `value` and each object and list in it a text: `false` where one of its parts is none that JSON can hold. */
  addTexts(value: object): boolean {
    const open = [value];
    const opened = new Set<object>();
    for (let holder = open.at(-1); holder; holder = open.at(-1)) {
      const waiting = this.addText(holder);
      const holdsItself = waiting && waiting.length > 0 && opened.has(holder);
      if (!waiting || holdsItself) return false;
      opened.add(holder);
      if (waiting.length === 0) open.pop();
      for (const part of waiting) open.push(part);
    }
    return true;
  }

  /** Gives one object or list its text, or returns the parts that need theirs before. */
  private addText(holder: object): object[] | undefined {
    if (this.texts.has(holder)) return [];
    if (!isPlain(holder)) return undefined;
    const names = Array.isArray(holder) ? undefined : Object.keys(holder).sort();
    const parts: unknown[] = names
      ? names.map((name) => (holder as Record<string, unknown>)[name])
      : [...(holder as [])];
    const texts: string[] = [];
    const waiting: object[] = [];
    for (const [index, part] of parts.entries()) {
      const text = this.textOf(part);
      if (text !== undefined) texts.push(names ? `${JSON.stringify(names[index])}:${text}` : text);
      else if (typeof part === 'object' && part !== null) waiting.push(part);
      else return undefined;
    }
    if (waiting.length > 0) return waiting;
    const text = names ? `{${texts.join()}}` : `[${texts.join()}]`;
    const short = this.shorts.get(text) ?? `#${this.shorts.size}`;
    this.shorts.set(text, short);
    this.texts.set(holder, short);
    return waiting;
  }

  private textOf(value: unknown): string | undefined {
    if (typeof value === 'object' && value !== null) return this.texts.get(value);
    if (typeof value === 'string') return JSON.stringify(value);
    return ['bigint', 'symbol', 'function'].includes(typeof value) ? undefined : String(value);
  }
}

function isPlain(holder: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(holder);
  return Array.isArray(holder) || prototype === null || Object.getPrototypeOf(prototype) === null;
}
