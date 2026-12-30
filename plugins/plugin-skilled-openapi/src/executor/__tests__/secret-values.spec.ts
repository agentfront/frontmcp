import { redactSecrets } from '../secret-values';

const SECRET = 'a+b/c="é"';

describe('redactSecrets', () => {
  it.each([
    ['as it is', SECRET],
    ['in JSON', JSON.stringify(SECRET).slice(1, -1)],
    ['percent-encoded', encodeURIComponent(SECRET)],
    ['HTML-escaped', 'a+b/c=&quot;é&quot;'],
  ])('replaces a text written %s', (_form, written) => {
    expect(redactSecrets(`Key ${written} is unknown`, [SECRET])).toBe('Key [REDACTED] is unknown');
  });

  it('replaces it in every string, name and number of a value', () => {
    const value = { list: ['key-12345', 1, null], 'key-12345': { code: 9876543 } };

    expect(redactSecrets(value, ['key-12345', '9876543'])).toEqual({
      list: ['[REDACTED]', 1, null],
      '[REDACTED]': { code: '[REDACTED]' },
    });
  });

  it('leaves texts of less than four characters, and a value without a secret', () => {
    const value = { id: 42, name: 'abc' };

    expect(redactSecrets(value, ['abc', ''])).toBe(value);
    expect(redactSecrets(value, ['key-12345'])).toEqual(value);
  });
});
