import { isShownLinear, matchStepsOf, type Matching } from '../match-steps';

/** Where a slower text was matched before, a text costs no more for being the first one. */
const LATER: Matching = { times: 1, slowest: Infinity };
const costOf = (pattern: RegExp, text: string, limit: number, matching = LATER) =>
  matchStepsOf(pattern, text, limit, matching).cost;

const manyWords = (count: number) => Array.from({ length: count }, (_, index) => `w${index}`).join('|');

describe('isShownLinear', () => {
  it.each([
    /^[A-Za-z0-9+/=]*$/,
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    /^data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/,
    /^[\s\S]*$/,
    /^(?:.|\r|\n)*$/,
    /^[\p{L}\p{N} ]*$/u,
    new RegExp('^\\p{L}+$'),
    /^\s*\S[\s\S]*$/,
    /^(?=.*[A-Z])(?=.*\d).{8,}$/,
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    /^[a-f0-9]{64}$/,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    /^.{1,100000}$/,
    /^https?:\/\//,
    /\S/,
    /^(?:yes|no)$/i,
    /^[a-z]+\.[a-z]+$/i,
    /^(?!-)[a-z-]+(?<!-)$/,
    // Two ways to read `12.`, but no more than that
    /^[01]?\d\d?\.$/,
    /^.*a.{12}$/,
  ])('takes %s for one with a time in proportion to the text', (pattern) => {
    expect(isShownLinear(pattern)).toBe(true);
  });

  it.each([
    /[a-z]+@/,
    /a+$/,
    /x.*y/,
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    /^a*b?a*$/,
    /a*a*b/,
    /^\s*[\w\s]+\s*$/,
    /^(?:a|a){30}$/,
    /^(?:a?){30}$/,
    /^(?:\w|\d)*$/,
    /^(?:a+)+$/,
    /([a-z]+)\1/,
    // Would be, but is not read so far
    /(?<=ab)c$/,
    /(?<=(?=b*c)a)/,
    /^.*a.{40}$/,
    new RegExp(`^(?:${manyWords(5_000)})$`),
    // As a text, since the compiler of the tests writes `u` for the flag
    new RegExp('^a$', 'v'),
  ])('does not say it of %s', (pattern) => {
    expect(isShownLinear(pattern)).toBe(false);
  });

  it.each([
    [/^[A-Z]+[a-z]+$/, true],
    [/^[A-Z]+[a-z]+$/i, false],
    [/^(?:.|\n)*$/, true],
    [/^(?:.|\n)*$/s, false],
  ])('reads %s with its flags', (pattern, isLinear) => {
    expect(isShownLinear(pattern)).toBe(isLinear);
  });
});

describe('matchStepsOf', () => {
  const a = 'a'.repeat(12);
  const cat = '\u{1f600}';

  // The steps as a plain backtracking matcher took them that tries everything in the order of the specification. It takes
  // two for each one that is counted, at most
  it.each<[string, string, string, string, number]>([
    ['two ways in a loop', '^(?:\\w|\\d)*$', '', `${'1'.repeat(12)}!`, 40_984],
    ['a loop in a loop', '^(?:a+)+$', '', `${a}!`, 32_794],
    ['lazy loops', '^(?:a+?)+?$', '', `${a}!`, 32_794],
    ['a loop that can take nothing', '^(?:a*)*$', '', `${a}!`, 32_795],
    ['loops of parts that can be empty', '^(?:(?:(?:a?)+)+)+$', '', 'aaa!', 22_414],
    ['a loop that is entered again in another', '^(?:(?:a?)+b*)+$', '', 'aaaaaaaa!', 341_174],
    ['a counted loop', '^(?:a|a){12}$', '', `${a}!`, 24_601],
    ['a counted loop of a part that can be empty', '^(?:a?){20}$', '', 'aaaaa!', 367_409],
    ['a longer one', '^(?:a?){70}$', '', 'aa!', 293_591],
    ['a search', '[a-z]+@', '', 'a'.repeat(100), 15_554],
    ['three loops', 'a*a*a*b', '', 'a'.repeat(30), 157_046],
    ['a back reference', '([a-z]+)\\1!', '', 'a'.repeat(30), 4_375],
    ['a back reference to a name', '(?<w>[a-z]+)\\k<w>!', '', 'a'.repeat(30), 4_375],
    ['a lookahead', '^(?=(?:a|a)*$)a', '', `${a}!`, 40_985],
    ['a lookahead at every place', '(?!a*$)b', '', 'a'.repeat(100), 10_706],
    ['a lookbehind', '(?<=a+)b', '', 'a'.repeat(100), 10_705],
    ['a lookahead in a lookbehind', '(?<=(?=a*!)a)b', '', 'a'.repeat(100), 15_953],
    ['a lookbehind at the start', '\\B(?<=(?:^){66,})[bc]{0,80}', 'u', '!', 200],
    ['ignored case', '^(?:[a-z]|[A-Z])*$', 'i', `${a}!`, 40_984],
    ['ignored case of Unicode', '^(?:k|\\u212a)*$', 'iu', `${'k'.repeat(12)}!`, 40_984],
    ['classes of Unicode', '^(?:\\p{L}|\\p{Lu})*$', 'u', `${'A'.repeat(12)}!`, 40_984],
    ['pairs of surrogates', `^(?:${cat}|[^a])*$`, 'u', `${cat.repeat(12)}a`, 40_984],
    ['halves of pairs', '^(?:\\ud83d|[^a])*$', '', `${'\ud83d'.repeat(12)}a`, 40_984],
    ['a flag of a group', '^(?i:[A-Z]|[a-z])*$', '', `${a}!`, 40_984],
  ])('is at least half of what a matcher takes for %s', (_name, source, flags, text, steps) => {
    expect(costOf(new RegExp(source, flags), text, Infinity)).toBeGreaterThanOrEqual(steps / 2);
  });

  it('counts the steps at the start of the text that a lookbehind comes back to', () => {
    // A matcher takes 70,460, of which 57,000 are for the loop of `^`
    expect(costOf(/(?<=b(?:^x?){20}(?:a|a)*)!/, `${'a'.repeat(8)}!`, Infinity)).toBeGreaterThan(40_000);
  });

  describe('as a cost', () => {
    // The lookbehind leaves one way to count
    const search = /(?<!-)[a-z]+@/;
    const text = 'a'.repeat(100);
    const first = matchStepsOf(search, text, Infinity);
    const later = costOf(search, text, Infinity);

    it('has each step as often as the text is matched, and the counting once', () => {
      const steps = costOf(search, text, Infinity, { times: 2, slowest: Infinity }) - later;

      expect(first.slowest).toBe(steps);
      expect(costOf(search, text, Infinity, { times: 30, slowest: Infinity })).toBe(later + 29 * steps);
      expect(costOf(search, text, later + 29 * steps - 1, { times: 30, slowest: Infinity })).toBe(Infinity);
      expect(costOf(search, text, Infinity, { times: Infinity, slowest: 0 })).toBe(Infinity);
    });

    it('has the steps ten times for the slowest text, whichever comes first', () => {
      const short = matchStepsOf(search, 'a'.repeat(10), Infinity);
      const both = short.cost + costOf(search, text, Infinity, { times: 1, slowest: short.slowest });

      expect(first.cost).toBe(later + 9 * first.slowest);
      expect(both).toBe(first.cost + costOf(search, 'a'.repeat(10), Infinity));
      expect(matchStepsOf(search, 'a', Infinity, { times: 1, slowest: 50 }).slowest).toBe(50);
    });

    it('has them once for a text of more than 1,000 characters, which does not count as the slowest', () => {
      const long = 'a'.repeat(1_001);

      expect(matchStepsOf(search, long, Infinity)).toEqual({ cost: costOf(search, long, Infinity), slowest: 0 });
    });
  });

  it.each([
    ['a long text', '[a-z]+@', 'a@ '.repeat(100_000), 40_000_000],
    ['a list of words', manyWords(1_000), 'w999', 300_000],
    // The first match ends the matching, though there are more ways than can be tried
    ['a list', '^[^,]+(,\\s*[^,]+)*$', Array(1_000).fill('item').join(', '), 5_000_000],
    ['a short list', '^[^,]+(,\\s*[^,]+)*$', Array(20).fill('item').join(', '), 60_000],
    ['a number', '^-?\\d*\\.?\\d*$', '7'.repeat(1_000), 500_000],
    ['a list of lazy loops', '^[^,]+?(,\\s*?[^,]+?)*?$', Array(100).fill('item').join(', '), 4_000_000],
    ['the second of two branches', '^(?:(?:a|a){12}b|(?:a|a)*)$', 'a'.repeat(900), 15_000_000],
    ['characters outside of ASCII', '^([^,]+,?)+$', '\u6771\u4eac,'.repeat(100), 2_000_000],
    ['pairs of surrogates', '^(?:\\p{L}|[^a])+$', '\u{20bb7}\u{1f600}'.repeat(100), 2_000_000, 'u'],
    ['a loop of parts that can be empty', '^(?:(?:a?)+b*)+$', 'ab'.repeat(200), 5_000_000],
  ])('is no more than needed for %s', (_name, source, text, limit, flags = '') => {
    expect(costOf(new RegExp(source, flags), text, 200_000_000)).toBeLessThanOrEqual(limit);
  });

  it.each([
    // Each takes the text at once if the part in question is read as one that always fits, and none of them matches
    ['the end of a text', '^(?:a|a)*$', '', '!'],
    ['a lookahead', '^(?:a|a)*(?=b)', '', ''],
    ['a negative lookahead', '^(?:a|a)*(?!a|$)', '', ''],
    ['a lookbehind', '^(?:a|a)*$(?<=b)', '', ''],
    ['a place that is no word boundary', '^(?:a|a)*$\\B', '', ''],
    ['the start of a line', '^(?:a|a)*$^', 'm', ''],
    ['the end of a line', '^(?:a|a)*$!', 'm', '!'],
    ['a back reference', '^(a|a)*\\1!$', '', 'b!'],
    ['a flag of a group', '^(?:a|a)*(?-i:A)$', 'i', ''],
    ['a character outside of ASCII', '^(?:a|a)*\\p{Lu}$', 'u', '\u6771'],
    ['a round without a character', '^(?:(?:a|a)*)*$', '', '!'],
  ])('does not take %s for one that fits', (_name, source, flags, end) => {
    const pattern = new RegExp(source, flags);

    expect(pattern.test(`${'a'.repeat(12)}${end}`)).toBe(false);
    expect(costOf(pattern, `${'a'.repeat(100)}${end}`, 200_000_000)).toBe(Infinity);
  });

  it('does not take a text of more rounds than a loop can have for one that fits', () => {
    expect(costOf(/^(?:a|a){1,70}$/, 'a'.repeat(100), 200_000_000)).toBe(Infinity);
  });

  it('is Infinity above the limit, and for a pattern that is too big to count', () => {
    expect(costOf(/[a-z]+@/, 'a'.repeat(2_000), 1_000_000)).toBe(Infinity);
    expect(costOf(/^(?:(?:(?:a?){90}){90}){90}$/, 'a', 1e9)).toBe(Infinity);
    expect(costOf(new RegExp(`${'('.repeat(1_000)}a|b?${')'.repeat(1_000)}`), 'a', 1e9)).toBe(Infinity);
    expect(costOf(new RegExp('^a$', 'v'), 'a', 1e9)).toBe(Infinity);
  });

  it('takes the same count again after it stopped at a limit', () => {
    const text = `${'abc'.repeat(500)}!`;
    const steps = costOf(/(?:a|b)*c+$/, text, Infinity);

    expect(costOf(/(?:a|b)*c+$/, text, 10_000)).toBe(Infinity);
    expect(costOf(/(?:a|b)*c+$/, text, Infinity)).toBe(steps);
  });

  it.each([
    ['a text without an end', /x[^.]*y/, 'x marks the spot '.repeat(1_000_000)],
    ['a loop in a loop', /^(?:\w+\s?)*$/, `${'word '.repeat(1_000_000)}!`],
    ['a list that is too long', /^[^,]+(?:,\s*[^,]+)*$/, 'item, item'.repeat(1_000_000)],
    ['nested counts', /^(?:(?:[a-z]{1,1000}){1,1000}){1,1000}$/, 'a'.repeat(1_000_000)],
    ['a lookbehind at every place', /(?<=[a-z]+)@/, 'a'.repeat(1_000_000)],
    ['many branches at every place', new RegExp(manyWords(5_000)), 'w1 w2 '.repeat(100_000)],
  ])('is counted in little time for %s', (_name, pattern, text) => {
    const started = performance.now();

    expect(costOf(pattern, text, 200_000_000)).toBe(Infinity);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
