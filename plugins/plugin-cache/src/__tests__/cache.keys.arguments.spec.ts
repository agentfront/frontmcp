import { namespacedName } from '@frontmcp/utils';

import { generationKeysOfCall, generationKeysOfTarget, keyByArguments } from '../cache.keys';

const encoded = (value: unknown) => JSON.stringify(keyByArguments(value));

/** An account whose id no property shows. */
class Account {
  readonly #id: string;
  constructor(id: string) {
    this.#id = id;
  }
  id(): string {
    return this.#id;
  }
}

class Folder {
  isPrototypeOf(): boolean {
    return false;
  }
}

class Stack extends Array<string> {
  override push(...items: string[]): number {
    return super.push(...items.reverse());
  }
}

describe('keyByArguments', () => {
  it('keeps plain JSON as it is, with object keys sorted', () => {
    expect(encoded({ b: [1, { d: null, c: 'x' }], a: true })).toBe('{"a":true,"b":[1,{"c":"x","d":null}]}');
  });

  it('gives each value a form of its own', () => {
    const values = [
      ...['12', 12, 12n, 0, -0, Number.NaN, Infinity, -Infinity, null, true, 'true', undefined],
      ...[new Date('2026-12-01'), new Date('2026-12-02'), new Date('invalid'), '2026-12-01T00:00:00.000Z'],
      ...[new URL('https://files.test/a'), new URL('https://files.test/b'), 'https://files.test/a'],
      ...[new Map([['a', 1]]), new Map([['a', 2]]), new Map([['b', 1]]), new Map(), { a: 1 }, {}],
      ...[new Set(['a']), new Set(['b']), new Set(), ['a'], ['b'], []],
      ...[new Uint8Array([1, 0]), new Uint8Array([1, 1]), new Uint16Array([1]), Buffer.from([1, 0]), [1, 0]],
      ...[{ $date: '2026-12-01T00:00:00.000Z' }, { $$date: '2026-12-01T00:00:00.000Z' }, { $bigint: '12' }],
      ...[JSON.parse('{"a":1,"__proto__":{"b":2}}'), JSON.parse('{"a":1,"__proto__":{"b":3}}')],
    ];
    const forms = values.flatMap((value) => [encoded(value), encoded({ value }), encoded([value])]);

    // Only `{ value: undefined }` is the form of another value: of `{}`
    expect(new Set(forms).size).toBe(forms.length - 1);
  });

  it('takes a property set to undefined for one left out', () => {
    expect(encoded({ id: 1, limit: undefined })).toBe(encoded({ id: 1 }));
  });

  it.each([
    ['a class instance', new Account('a')],
    ['a subclass of a built-in class', new (class Tags extends Set {})(['a'])],
    ['an instance of a class with a method that `Object.prototype` has', new Folder()],
    ['an instance of a list class with a `push` of its own', new Stack('a')],
    ['a Date with a property of its own', Object.assign(new Date(0), { zone: 'UTC' })],
    ['an array with a property of its own', Object.assign(['a'], { index: 1 })],
    ['an array with a gap', Array(1)],
    ['an object with a symbol key', { [Symbol('region')]: 'eu' }],
    ['an object with a hidden property', Object.defineProperty({}, 'region', { value: 'eu' })],
    ['an object that inherits from another', Object.create({ region: 'eu' })],
    ['an object that inherits a name of `Object.prototype`', Object.create({ region: 'eu', isPrototypeOf: 1 })],
    ['a function', () => 1],
    ['a symbol', Symbol('a')],
    ['a RegExp', /a/],
    ['an Error', new Error('a')],
    ['a boxed string', Object('a')],
  ])('refuses %s, at the top and nested', (_kind, value) => {
    for (const input of [value, { value }, [value], new Map([['value', value]])]) {
      expect(() => keyByArguments(input)).toThrow('cannot key by');
    }
  });
});

describe('the generations of arguments', () => {
  const call = (input: unknown) => ({
    toolName: 'report',
    toolFullName: namespacedName('app', 'report'),
    input,
    identity: undefined,
    tags: [],
  });
  const source = { callerIdentity: undefined, callingApp: 'app' };

  it('are found by a target with an equal Date', async () => {
    const [target] = await generationKeysOfTarget({ tool: 'report', input: { day: new Date(0) } }, source);

    expect(generationKeysOfCall(call({ day: new Date(0) }))).toContain(target);
    expect(generationKeysOfCall(call({ day: new Date(1) }))).not.toContain(target);
  });

  it('are none for a target no entry is kept under', async () => {
    const input = { account: new Account('a') };

    await expect(generationKeysOfTarget({ tool: 'report', input }, source)).resolves.toEqual([]);
  });
});
