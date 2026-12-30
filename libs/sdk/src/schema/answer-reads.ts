import { AjvJsonSchemaValidator } from '@frontmcp/protocol';

/** The reads that checking one answer can take: about a second. */
const MAX_READS = 5_000_000;
const MAX_ERRORS = 100_000;
const MAX_ERRORS_NAMED = 100;
const MAX_ERROR_LENGTH = 10_000;

const CHARACTERS_OF_A_READ = 64;
const VALUES_OF_A_READ = 16;
const COMPARISONS_OF_A_READ = 32;
const ERRORS_OF_A_READ = 32;

/** As in Ajv's own pattern, with one way to read a user and a password, so its steps grow only as the text does. */
const URL_PATTERN =
  /^(?:https?|ftp):\/\/(?:\S+@)?(?:(?!(?:10|127)(?:\.\d{1,3}){3})(?!(?:169\.254|192\.168)(?:\.\d{1,3}){2})(?!172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)(?:\.(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)*(?:\.(?:[a-z\u{00a1}-\u{ffff}]{2,})))(?::\d{2,5})?(?:\/[^\s]*)?$/iu;

type Json = Record<string, unknown>;
type AjvCode = object;

interface AjvError {
  instancePath: string;
  message?: string;
}

/** What Ajv gives a keyword to write its code with: `it` is one for each place of a schema. */
interface KeywordContext {
  it: { schema: Json };
  data: AjvCode;
  gen: { code(code: AjvCode): unknown; scopeValue(prefix: string, value: { ref: unknown }): AjvCode };
}

interface AjvKeyword {
  code?(context: KeywordContext, type?: string): void;
}

interface AjvEngine {
  constructor: {
    _(parts: TemplateStringsArray, ...values: (AjvCode | number | boolean)[]): AjvCode;
    Name: new (name: string) => AjvCode;
  };
  RULES: { all: Record<string, { definition: AjvKeyword } | boolean | undefined> };
  logger: object;
  addFormat(name: string, check: (text: string) => boolean): unknown;
  errorsText(errors?: AjvError[] | null, options?: object): string;
}

/** An answer that was not checked to its end. */
export class ReadLimitError extends Error {}

/** The MCP SDK's own validator, with a limit on the reads of each value. A check throws {@link ReadLimitError} there. */
export function limitedValidator(): Pick<AjvJsonSchemaValidator, 'getValidator'> {
  const validator = new AjvJsonSchemaValidator();
  const engine = (validator as unknown as { _ajv: AjvEngine })._ajv;
  const reads = new Reads();
  countReads(engine, reads);
  engine.addFormat('url', (text) => !/\s/.test(text) && URL_PATTERN.test(text));
  // It would print the code of a check that it cannot compile
  engine.logger = Object.create(engine.logger, { error: { value: () => undefined } });
  const { errorsText } = engine;
  engine.errorsText = (errors, options) =>
    errorsText.call(engine, errors?.slice(0, MAX_ERRORS_NAMED), options).slice(0, MAX_ERROR_LENGTH);
  return {
    getValidator<Value>(schema: Parameters<AjvJsonSchemaValidator['getValidator']>[0]) {
      // With `$async`, the check would give a promise
      const { $async: _asynchronous, ...own } = schema as Json;
      const check = validator.getValidator<Value>(own);
      return (value: unknown) => {
        reads.start();
        try {
          return check(value);
        } catch (error) {
          throw error instanceof RangeError ? new ReadLimitError() : error;
        }
      };
    },
  };
}

/** Has the code that Ajv writes for each place of a schema count what it reads there, before it reads it. */
function countReads(engine: AjvEngine, reads: Reads): void {
  const { _, Name } = engine.constructor;
  const errors = new Name('errors');
  const counted = new WeakMap<object, Set<string | undefined>>();
  const countPlace = ({ it, data, gen }: KeywordContext, type?: string): void => {
    const types = counted.get(it) ?? new Set();
    if (types.has(type)) return;
    counted.set(it, types.add(type));
    const count = gen.scopeValue('func', { ref: reads.count });
    const { own, names } = workOf(it.schema);
    gen.code(_`${count}(${data}, ${errors}, ${own}, ${names}, ${comparesItems(it.schema)})`);
  };
  for (const [keyword, rule] of Object.entries(engine.RULES.all)) {
    if (typeof rule !== 'object') continue;
    const { definition } = rule;
    const { code } = definition;
    if (!code) continue;
    definition.code = (context, type) => {
      countPlace(context, type);
      if (keyword !== '$ref') return code(context, type);
      // Each one copies the errors before it, and those it finds
      const copy = context.gen.scopeValue('func', { ref: reads.countCopy });
      context.gen.code(_`${copy}(${errors})`);
      code(context, type);
      context.gen.code(_`${copy}(${errors})`);
    };
  }
}

/** The reads of one value. */
class Reads {
  private left = 0;

  start(): void {
    this.left = MAX_READS;
  }

  readonly count = (value: unknown, errors: number, own: number, ofName: number, comparesItems: boolean): void => {
    this.take(own);
    if (errors > MAX_ERRORS) throw new ReadLimitError();
    if (typeof value === 'string') this.take(value.length / CHARACTERS_OF_A_READ);
    if (typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      this.take(value.length);
      if (comparesItems) this.take((value.length * this.partsOf(value)) / COMPARISONS_OF_A_READ);
      return;
    }
    const names = Object.keys(value);
    this.take(names.length * ofName);
    for (const name of names) this.take((name.length * ofName) / CHARACTERS_OF_A_READ);
  };

  readonly countCopy = (errors: number): void => this.take(errors / ERRORS_OF_A_READ);

  private take(reads: number): void {
    this.left -= reads;
    if (this.left < 0) throw new ReadLimitError();
  }

  private partsOf(value: object): number {
    const open: unknown[] = [value];
    let parts = 0;
    while (open.length > 0) {
      const part = open.pop();
      parts += typeof part === 'string' ? 1 + part.length / CHARACTERS_OF_A_READ : 1;
      if (typeof part !== 'object' || part === null) continue;
      const inner = Object.values(part);
      this.take(inner.length / VALUES_OF_A_READ);
      for (const each of inner) open.push(each);
    }
    return parts;
  }
}

/** What a place of a schema has Ajv read by itself, and for each name of an object. */
function workOf(schema: Json): { own: number; names: number } {
  let own = 1;
  for (const [keyword, held] of Object.entries(schema)) {
    if (keyword === 'const' || keyword === 'enum') own += valuesIn(held) / VALUES_OF_A_READ;
    else if (Array.isArray(held)) own += held.length;
    else if (typeof held === 'object' && held !== null) own += Object.keys(held).length / VALUES_OF_A_READ;
  }
  return { own, names: 1 + Object.keys(schema['patternProperties'] ?? {}).length };
}

function valuesIn(held: unknown): number {
  const open = [held];
  let values = 0;
  while (open.length > 0) {
    const part = open.pop();
    values += typeof part === 'string' ? 1 + part.length / CHARACTERS_OF_A_READ : 1;
    if (typeof part === 'object' && part !== null) for (const inner of Object.values(part)) open.push(inner);
  }
  return values;
}

/** Whether Ajv compares each item with each other one: it does not where all of them are plain values. */
function comparesItems({ uniqueItems, items }: Json): boolean {
  if (uniqueItems !== true) return false;
  const type = typeof items === 'object' && items !== null && 'type' in items ? items.type : [];
  const types = Array.isArray(type) ? type : [type];
  return types.length === 0 || types.includes('object') || types.includes('array');
}
