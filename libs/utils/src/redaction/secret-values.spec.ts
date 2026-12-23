import { redactSecrets } from './secret-values';

const SECRET = 'sk-Live/8+f"é=';

describe('redactSecrets', () => {
  it('replaces a secret in the strings, names and numbers of a JSON value, and copies the rest', () => {
    const value = {
      error: 'key sk-live-1 is not valid, sk-live-1',
      keys: [{ 'sk-live-1': true }, 'none', null],
      code: 12345678,
      retryAfter: 1234,
    };

    expect(redactSecrets(value, ['sk-live-1', '12345678'])).toEqual({
      error: 'key [REDACTED] is not valid, [REDACTED]',
      keys: [{ '[REDACTED]': true }, 'none', null],
      code: '[REDACTED]',
      retryAfter: 1234,
    });
    expect(value.code).toBe(12345678);
  });

  it.each([
    ['as it is', SECRET],
    ['as JSON', JSON.stringify(SECRET).slice(1, -1)],
    ['as JSON with escaped slashes', JSON.stringify(SECRET).slice(1, -1).replaceAll('/', '\\/')],
    ['as JSON in ASCII', 'sk-Live/8+f\\"\\u00E9='],
    ['percent-encoded', encodeURIComponent(SECRET)],
    ['percent-encoded in lower case', encodeURIComponent(SECRET).toLowerCase().replace('live', 'Live')],
    ['percent-encoded as Latin-1', 'sk-Live%2F8%2Bf%22%E9%3D'],
    [
      'percent-encoded in full',
      Array.from(new TextEncoder().encode(SECRET), (byte) => `%${byte.toString(16)}`).join(''),
    ],
    ['with HTML names', 'sk-Live/8+f&quot;é='],
    ['with HTML numbers', 'sk-Live&#x2F;8&#43;f&#34;&#233;&#61;'],
    ['as Latin-1 bytes read as UTF-8', 'sk-Live/8+f"\ufffd='],
  ])('finds a secret written %s', (_form, written) => {
    expect(redactSecrets(`token <${written}> refused`, [SECRET])).toBe('token <[REDACTED]> refused');
  });

  it('finds a space written as `+` or `%20`', () => {
    expect(redactSecrets('q=pass+phrase&r=pass%20phrase', ['pass phrase'])).toBe('q=[REDACTED]&r=[REDACTED]');
  });

  it('finds a secret with a percent sign, as it is and encoded', () => {
    expect(redactSecrets('a%2Fb and a%252Fb', ['a%2Fb'])).toBe('[REDACTED] and [REDACTED]');
  });

  it('replaces the longest secret that stands in a place', () => {
    expect(redactSecrets('Bearer abcd1234, then abcd1234', ['abcd1234', 'Bearer abcd1234'])).toBe(
      '[REDACTED], then [REDACTED]',
    );
  });

  it('keeps a text that only begins like a secret, or has another case', () => {
    const text = 'sk-live-2 and SK-LIVE-1 and 100% &amp; sk-live';

    expect(redactSecrets(text, ['sk-live-1'])).toBe(text);
  });

  it('returns the value as given without a secret of at least 4 characters', () => {
    const value = { id: 'abc' };

    expect(redactSecrets(value, [])).toBe(value);
    expect(redactSecrets(value, ['', 'abc'])).toBe(value);
  });
});
