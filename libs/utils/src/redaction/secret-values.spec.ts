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

  it('gives the parts that hold no secret as they are, and a class instance that holds one as JSON writes it', () => {
    class Row {
      constructor(readonly key: string) {}
    }
    const kept = { row: new Row('none'), at: new Date(0) };

    const redacted = redactSecrets({ kept, row: new Row('sk-live-1') }, ['sk-live-1']) as { kept: unknown };

    expect(redacted).toEqual({ kept, row: { key: '[REDACTED]' } });
    expect(redacted.kept).toBe(kept);
    expect(redactSecrets(kept, ['sk-live-1'])).toBe(kept);
  });

  it('gives a Map, a Set and an Error that hold a secret as sanitizeToJson() does', () => {
    const map = new Map([
      ['host', 'desk'],
      ['key', 'sk-live-1'],
    ]);
    const error = new Error('key sk-live-1 refused');

    const redacted = redactSecrets({ map, set: new Set(['desk', 'sk-live-1']), error }, ['sk-live-1']);

    expect(redacted).toEqual({
      map: { host: 'desk', key: '[REDACTED]' },
      set: ['desk', '[REDACTED]'],
      error: { name: 'Error', message: 'key [REDACTED] refused', stack: expect.stringContaining('[REDACTED] refused') },
    });
  });

  it('reads the members of an object whose toJSON() throws', () => {
    const row = {
      key: 'sk-live-1',
      toJSON: () => {
        throw new Error('not written');
      },
    };

    expect(redactSecrets(row, ['sk-live-1'])).toMatchObject({ key: '[REDACTED]' });
  });

  it('reads objects that link to each other once', () => {
    let written = 0;
    class Model {
      links: Model[] = [];
      constructor(readonly id: number) {}
      toJSON() {
        written++;
        return { id: this.id };
      }
    }
    const models = Array.from({ length: 7 }, (_, id) => new Model(id));
    for (const model of models) model.links = models.filter((other) => other !== model);

    expect(redactSecrets({ models, key: 'sk-live-1' }, ['sk-live-1'])).toEqual({
      models: models.map(({ id }) => ({ id })),
      key: '[REDACTED]',
    });
    expect(written).toBeLessThan(50);
  });

  it('writes an object the same in each place, also where another one links back to it', () => {
    class Reply {
      thread?: Thread;
      toJSON() {
        return { text: 'thanks' };
      }
    }
    class Thread {
      constructor(readonly reply: Reply) {
        reply.thread = this;
      }
      toJSON() {
        return { reply: this.reply };
      }
    }
    const reply = new Reply();

    expect(redactSecrets([reply, new Thread(reply), 'sk-live-1'], ['sk-live-1'])).toEqual([
      { text: 'thanks' },
      { reply: { text: 'thanks' } },
      '[REDACTED]',
    ]);
  });

  it('names the longest of the secrets that begin or end in the same place', () => {
    for (const text of ['<abcd1234-key>', '<%61bcd1234-key>']) {
      const onFound = jest.fn();
      expect(redactSecrets(text, ['abcd1234', 'abcd1234-key', '1234-key'], onFound)).toBe('<[REDACTED]>');
      expect(onFound.mock.calls).toEqual([['abcd1234-key']]);
    }
  });

  it('names each secret it replaces', () => {
    const found: string[] = [];

    redactSecrets(['sk-live-1', 'sk-live-3 sk-live-1'], ['sk-live-1', 'sk-live-2', 'sk-live-3'], (secret) =>
      found.push(secret),
    );

    expect(found).toEqual(['sk-live-1', 'sk-live-3', 'sk-live-1']);
  });

  it('goes on where it was after an `onFound` that redacts with the same secrets', () => {
    const logged: unknown[] = [];
    const log = (secret: string) => logged.push(redactSecrets(`found ${secret}`, ['sk-live-1']));

    expect(redactSecrets('first sk-live-1, last sk-live-1.', ['sk-live-1'], log)).toBe(
      'first [REDACTED], last [REDACTED].',
    );
    expect(logged).toEqual(['found [REDACTED]', 'found [REDACTED]']);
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
    ['with HTML numbers from the second character', 's&#107;-Live/8+f"é='],
    ['with HTML numbers from the first character', '&#115;k-Live/8+f"é='],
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

  it.each([
    ['before hexadecimal digits', 'sk-live-1%', 'a sk-live-1%20', 'a [REDACTED]20'],
    ['after a percent sign', 'abcd-1234', '%abcd-1234%', '%[REDACTED]%'],
    ['after `\\u`', 'abcd-1234', 'C:\\uabcd-1234', 'C:\\u[REDACTED]'],
    ['that ends in a backslash', 'sk-live-1\\', 'sk-live-1\\ or', '[REDACTED] or'],
    ['that ends in an ampersand', 'sk-live-1&', 'sk-live-1&lt;', '[REDACTED]lt;'],
    ['of which one character is garbled', 'd\u00e9j\u00e0-vu', 'd\u00e9j\ufffd-vu', '[REDACTED]'],
  ])('finds a secret %s, where the text has it as it is', (_title, secret, text, expected) => {
    expect(redactSecrets(text, [secret])).toBe(expected);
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

  it('finds a secret whose characters are written in several ways', () => {
    expect(redactSecrets('<\\s%6b&#45;L\\u0069ve/8%2bf&quot;%C3%A9=>', [SECRET])).toBe('<[REDACTED]>');
    expect(redactSecrets('key \\ud83d\\udd11-one, %F0%9F%94%91-one, &#128273;-one', ['\u{1f511}-one'])).toBe(
      'key [REDACTED], [REDACTED], [REDACTED]',
    );
  });

  it('replaces secrets that overlap as one', () => {
    expect(redactSecrets('1abcdefgh2', ['abcdef', 'defgh'])).toBe('1[REDACTED]2');
    expect(redactSecrets('xaaaaaaay', ['aaaa'])).toBe('x[REDACTED]y');
  });

  it('finds the secrets of one list after those of another', () => {
    for (let round = 0; round < 3; round++) {
      expect(redactSecrets('key-one key-two', ['key-one'])).toBe('[REDACTED] key-two');
      expect(redactSecrets('key-one key-two', ['key-two'])).toBe('key-one [REDACTED]');
    }
  });

  it('returns the value as given without a secret of at least 4 characters', () => {
    const value = { id: 'abc' };

    expect(redactSecrets(value, [])).toBe(value);
    expect(redactSecrets(value, ['', 'abc'])).toBe(value);
  });
});
