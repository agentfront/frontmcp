import { repeatProblem } from '../repeated-values';
import { dumpYaml, loadAllYaml, loadYaml } from '../yaml';

const MERGE = 'base: &base\n  kind: none\n  retries: 2\nprod:\n  <<: *base\n  retries: 5\n';
const MERGE_LIST = 'a: &a { x: 1 }\nb: &b { y: 2 }\nc:\n  <<: [*a, *b]\n  z: 3\n';
const TIMESTAMPS = 'day: 2024-05-05\nat: 2026-05-01T12:00:00.000Z\n';

describe('loadYaml', () => {
  it('merges << keys, single and listed', () => {
    expect(loadYaml(MERGE)).toEqual({ base: { kind: 'none', retries: 2 }, prod: { kind: 'none', retries: 5 } });
    expect(loadYaml(MERGE_LIST)).toMatchObject({ c: { x: 1, y: 2, z: 3 } });
  });

  it('reads timestamps as Date', () => {
    expect(loadYaml(TIMESTAMPS)).toEqual({
      day: new Date('2024-05-05T00:00:00.000Z'),
      at: new Date('2026-05-01T12:00:00.000Z'),
    });
  });

  it('keeps << a plain key and timestamps strings with core', () => {
    expect(loadYaml(MERGE, { core: true })).toEqual({
      base: { kind: 'none', retries: 2 },
      prod: { '<<': { kind: 'none', retries: 2 }, retries: 5 },
    });
    expect(loadYaml(TIMESTAMPS, { core: true })).toEqual({ day: '2024-05-05', at: '2026-05-01T12:00:00.000Z' });
  });

  it.each([
    ['empty', ''],
    ['blank', '  \n\n'],
    ['comment-only', '# nothing yet\n'],
  ])('gives undefined for %s input', (_name, text) => {
    expect(loadYaml(text)).toBeUndefined();
    expect(loadYaml(text, { core: true })).toBeUndefined();
  });

  it('gives null for a document that is only a marker', () => {
    expect(loadYaml('---\n')).toBeNull();
  });

  it('reads the YAML 1.2 core scalars, keeping yes/no strings', () => {
    expect(loadYaml('a: yes\nb: true\nc: ~\nd: 0x1F\ne: .inf\nf: 1.10\n')).toEqual({
      a: 'yes',
      b: true,
      c: null,
      d: 31,
      e: Infinity,
      f: 1.1,
    });
  });

  it('reads !!binary, !!omap and !!pairs', () => {
    expect(loadYaml('b: !!binary aGVsbG8=\no: !!omap [a: 1]\np: !!pairs [a: 1]\n')).toEqual({
      b: new Uint8Array([104, 101, 108, 108, 111]),
      o: [{ a: 1 }],
      p: [['a', 1]],
    });
  });

  it('keeps __proto__ an own key', () => {
    const loaded = loadYaml('__proto__: { polluted: true }\n') as Record<string, unknown>;
    expect(Object.getPrototypeOf(loaded)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(loaded, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('throws on more than one document', () => {
    expect(() => loadYaml('a: 1\n---\nb: 2\n')).toThrow('expected a single document in the stream, but found more');
  });

  it('throws on invalid YAML, naming the file', () => {
    expect(() => loadYaml('a: [1, 2\n', { filename: 'frontmcp.yaml' })).toThrow(/frontmcp\.yaml/);
  });

  it('refuses complex mapping keys and !!set', () => {
    expect(() => loadYaml('? [a, b]\n: 1\n')).toThrow('complex keys');
    expect(() => loadYaml('s: !!set { a, b }\n')).toThrow('unknown mapping tag');
  });
});

/** A list whose parts each hold the one before twice, so the last comes to 2^levels when it is written out. */
const doubled = (levels: number, first = '{ kind: none }') =>
  [`- &a0 ${first}`, ...Array.from({ length: levels }, (_, at) => `- &a${at + 1} [*a${at}, *a${at}]`), ''].join('\n');

describe('what the aliases of a document repeat', () => {
  it('is read when it is small, and stays one object', () => {
    const list = loadYaml(doubled(3)) as unknown[][];

    expect(list).toHaveLength(4);
    expect(list[1][0]).toBe(list[0]);
    expect(list[1][1]).toBe(list[0]);
  });

  it.each([{}, { core: true }])('comes to 500,000 values at most: %j', (options) => {
    const message = 'its repeated parts come to more than 500000 values when they are written out';

    expect(() => loadYaml(doubled(40), options)).toThrow(message);
    expect(() => loadAllYaml(`a: 1\n---\n${doubled(40)}`, options)).toThrow(message);
  });

  it('comes to 50,000,000 characters at most', () => {
    expect(() => loadYaml(doubled(14, `{ text: ${'x'.repeat(5_000)} }`))).toThrow('more than 50000000 characters');
  });

  it.each([
    ['a text', '*t'],
    ['a name', '{ *t : 1 }'],
  ])('comes to 50,000,000 characters at most for %s too', (_what, repeated) => {
    const list = (times: number) => `- &t ${'x'.repeat(100_000)}\n${`- ${repeated}\n`.repeat(times)}`;

    expect(loadYaml(list(500))).toHaveLength(501);
    expect(() => loadYaml(list(501))).toThrow('more than 50000000 characters when they are written out');
  });

  it.each([{ limitAliases: false }, { core: true, limitAliases: false }])(
    'is left to the caller with %j',
    (options) => {
      expect(loadYaml(doubled(40), options)).toHaveLength(41);
    },
  );

  it('is refused with the name of the file', () => {
    expect(() => loadYaml(doubled(40), { filename: 'config.yml' })).toThrow('the YAML in config.yml repeat too much');
  });

  it('does not limit a document without aliases', () => {
    const items = Array.from({ length: 1_000 }, (_, at) => `- { id: ${at} }`).join('\n');

    expect(loadYaml(items)).toHaveLength(1_000);
  });
});

describe('repeatProblem', () => {
  it('counts each further place of a part, with all that is in it', () => {
    const part = { name: 'ab', list: [1, 2] };
    const limits = { maxValues: 5, maxText: 100 };

    expect(repeatProblem([part, part], limits)).toBeUndefined();
    expect(repeatProblem([part, part, part], limits)).toBe('its repeated parts come to more than 5 values');
    expect(repeatProblem([part, part], { maxValues: 100, maxText: 9 })).toBe(
      'its repeated parts come to more than 9 characters',
    );
    expect(repeatProblem([part, part], { maxValues: 100, maxText: 10 })).toBeUndefined();
  });

  it('counts the characters of a text and of a name that were there before', () => {
    const limits = { maxValues: 0, maxText: 6 };

    expect(repeatProblem({ one: 'two', two: 'one', list: ['a long text', 'another one'] }, limits)).toBeUndefined();
    expect(repeatProblem([{ one: 'two' }, { two: 'one' }, { list: 't' }, 't'], limits)).toBe(
      'its repeated parts come to more than 6 characters',
    );
  });

  it('counts bytes as one value, and does not follow a part into itself', () => {
    const bytes = new Uint8Array(1_000);
    const node: Record<string, unknown> = {};
    node['self'] = node;

    expect(repeatProblem([bytes, bytes, node], { maxValues: 1, maxText: 1_000 })).toBeUndefined();
    expect(repeatProblem('text', { maxValues: 0, maxText: 0 })).toBeUndefined();
  });
});

describe('loadAllYaml', () => {
  it('reads every document with the same schema as loadYaml', () => {
    expect(loadAllYaml(`${MERGE}---\n${TIMESTAMPS}`)).toEqual([
      loadYaml(MERGE),
      { day: new Date('2024-05-05T00:00:00.000Z'), at: new Date('2026-05-01T12:00:00.000Z') },
    ]);
    expect(loadAllYaml(`${MERGE}---\n${TIMESTAMPS}`, { core: true })[1]).toEqual({
      day: '2024-05-05',
      at: '2026-05-01T12:00:00.000Z',
    });
  });

  it('gives [] for input with no document', () => {
    expect(loadAllYaml('')).toEqual([]);
    expect(loadAllYaml('# nothing\n')).toEqual([]);
  });
});

describe('dumpYaml', () => {
  it('round-trips through loadYaml', () => {
    const value = { name: 'review', on: 'yes', day: '2024-05-05', list: ['a: b', '#c'], nested: { n: 1, t: true } };
    expect(loadYaml(dumpYaml(value))).toEqual(value);
  });

  it('passes options through', () => {
    expect(dumpYaml({ text: 'x'.repeat(100) + ' y'.repeat(10) }, { lineWidth: -1 })).not.toContain('\n  ');
  });
});
