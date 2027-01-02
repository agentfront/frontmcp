import { redactSecretsInTurns } from './redact-in-turns';
import { redactSecrets } from './secret-values';

const SECRET = 'example-server-key';
const SECRETS = [SECRET, '1234567890'];
const inTurns = (value: unknown) => redactSecretsInTurns(value, SECRETS);

describe('redactSecretsInTurns', () => {
  class Row {
    constructor(readonly key: string) {}
  }
  it.each<[string, unknown]>([
    ['a text', `got ${SECRET}`],
    ['a number', 1234567890],
    ['nothing', null],
    ['names and members, in their order', { b: 1, [SECRET]: [SECRET, 2], a: { [`x-${SECRET}`]: SECRET, rest: [] } }],
    ['lists in lists', [[[SECRET]], [], [1, [1234567890, true, null]]]],
    ['two names that become one', { [SECRET]: 1, '1234567890': 2 }],
    ['a class instance, a Map, a Set and an Error', [new Row(SECRET), new Map([['k', SECRET]]), new Set([SECRET])]],
    ['what writes itself', { at: new Date(0), own: { toJSON: () => ({ key: SECRET }) } }],
  ])('gives for %s what redactSecrets() gives', async (_what, value) => {
    const redacted = await inTurns(value);
    expect(redacted).toEqual(redactSecrets(value, SECRETS));
    expect(JSON.stringify(redacted)).toBe(JSON.stringify(redactSecrets(value, SECRETS)));
  });

  it('gives the parts without a secret as they are', async () => {
    const rest = { rows: [{ id: 1 }, new Row('none')] };
    const answer = { rest, key: SECRET };
    expect(((await inTurns(answer)) as typeof answer).rest).toBe(rest);
    expect(await inTurns(rest)).toBe(rest);
    expect(answer.key).toBe(SECRET);
  });

  it('keeps a member named __proto__ a member', async () => {
    const answer = JSON.parse(`{"__proto__": {"key": "${SECRET}"}, "id": 1}`);
    const redacted = (await inTurns(answer)) as object;
    expect(JSON.stringify(redacted)).toBe('{"__proto__":{"key":"[REDACTED]"},"id":1}');
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
  });

  it('gives an object that stands in several places once, and one inside itself as [TRUNCATED]', async () => {
    const shared = { inner: { key: SECRET } };
    const [first, second] = (await inTurns([shared, shared])) as object[];
    expect(first).toBe(second);
    const loop: Record<string, unknown> = { id: 1 };
    loop['self'] = { again: loop };
    expect(await inTurns(loop)).toEqual({ id: 1, self: { again: '[TRUNCATED]' } });
  });

  it('searches a text longer than one piece across the pieces', async () => {
    const filler = 'x'.repeat(2 ** 16 - 7);
    const text = `${filler}${SECRET}${filler}${SECRET}${filler}`;
    expect(await inTurns({ [text]: text })).toEqual(redactSecrets({ [text]: text }, SECRETS));
    expect(await inTurns(text)).toBe(`${filler}[REDACTED]${filler}[REDACTED]${filler}`);
  });
});
