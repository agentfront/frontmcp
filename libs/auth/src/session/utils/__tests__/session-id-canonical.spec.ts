import { base64urlDecode, base64urlEncode, decryptValue, randomBytes } from '@frontmcp/utils';

import {
  decryptSessionJson,
  encryptJson,
  getKey,
  isCanonicalBase64url,
  isCanonicalSessionId,
  resetCachedKey,
  safeDecrypt,
} from '../session-crypto.utils';

/**
 * A session id (`iv.tag.ct`, each part base64url) has one spelling. Base64url decoders ignore the
 * bits of the last character that fall past the last byte, so a part whose length is 2 or 3 modulo
 * 4 can be spelled several ways that decode to the same bytes. Only the spelling `encryptJson`
 * writes names the session; every other one is refused before decryption, as an unknown id is.
 */

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  getEnv: (key: string) => process.env[key],
  isProduction: () => process.env['NODE_ENV'] === 'production',
}));

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Node's own canonical test: the part decodes and re-encodes to itself. */
function roundTrips(part: string): boolean {
  return Buffer.from(part, 'base64url').toString('base64url') === part;
}

/** Every other spelling of `part` that differs only in its last character and decodes to the same bytes. */
function lastCharacterAliases(part: string): string[] {
  const bytes = Buffer.from(part, 'base64url');
  return [...ALPHABET]
    .map((c) => `${part.slice(0, -1)}${c}`)
    .filter((alias) => alias !== part && Buffer.from(alias, 'base64url').equals(bytes));
}

function withPart(sessionId: string, index: number, part: string): string {
  const parts = sessionId.split('.');
  parts[index] = part;
  return parts.join('.');
}

/** A session id whose ciphertext part has `length % 4 === mod`: the payload is padded until it has. */
function sessionIdWithCiphertextLengthMod(mod: number, payload: Record<string, unknown> = {}): string {
  for (let pad = 0; pad < 8; pad++) {
    const id = encryptJson({ ...payload, pad: 'x'.repeat(pad) });
    if (id.split('.')[2].length % 4 === mod) return id;
  }
  throw new Error(`no payload gave a ciphertext part of length ${mod} mod 4`);
}

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv, MCP_SESSION_SECRET: 'canonical-session-id-spec-secret-0123456789' };
  delete process.env['NODE_ENV'];
  resetCachedKey();
});

afterAll(() => {
  process.env = originalEnv;
  resetCachedKey();
});

describe('isCanonicalBase64url', () => {
  it.each([1, 2, 3, 4, 5, 6, 12, 16, 31, 32, 33, 100])('accepts the encoding of every %i-byte string', (size) => {
    for (let i = 0; i < 50; i++) {
      const part = base64urlEncode(randomBytes(size));
      expect(isCanonicalBase64url(part)).toBe(true);
      expect(roundTrips(part)).toBe(true);
    }
  });

  it('refuses each of the 15 other spellings of every one-byte part (length 2 mod 4)', () => {
    for (let byte = 0; byte < 256; byte++) {
      const part = base64urlEncode(new Uint8Array([byte]));
      const aliases = lastCharacterAliases(part);

      expect(part).toHaveLength(2);
      expect(isCanonicalBase64url(part)).toBe(true);
      expect(aliases).toHaveLength(15);
      for (const alias of aliases) {
        expect(base64urlDecode(alias)).toEqual(base64urlDecode(part));
        expect(roundTrips(alias)).toBe(false);
        expect(isCanonicalBase64url(alias)).toBe(false);
      }
    }
  });

  it('refuses each of the 3 other spellings of every two-byte part (length 3 mod 4)', () => {
    for (let first = 0; first < 256; first += 17) {
      for (let second = 0; second < 256; second++) {
        const part = base64urlEncode(new Uint8Array([first, second]));
        const aliases = lastCharacterAliases(part);

        expect(part).toHaveLength(3);
        expect(isCanonicalBase64url(part)).toBe(true);
        expect(aliases).toHaveLength(3);
        for (const alias of aliases) expect(isCanonicalBase64url(alias)).toBe(false);
      }
    }
  });

  it('has no other spelling to refuse for a part of length 0 mod 4', () => {
    for (let i = 0; i < 200; i++) {
      const part = base64urlEncode(randomBytes(3 * (1 + (i % 8))));

      expect(part.length % 4).toBe(0);
      expect(lastCharacterAliases(part)).toEqual([]);
      expect(isCanonicalBase64url(part)).toBe(true);
    }
  });

  it('agrees with the round trip through Buffer for every last character of parts of each length', () => {
    for (const size of [1, 2, 3, 4, 5, 6, 16]) {
      const part = base64urlEncode(randomBytes(size));
      for (const c of ALPHABET) {
        const candidate = `${part.slice(0, -1)}${c}`;
        expect(isCanonicalBase64url(candidate)).toBe(roundTrips(candidate));
      }
    }
  });

  it('refuses the empty string and lengths no byte string encodes to (1 mod 4)', () => {
    expect(isCanonicalBase64url('')).toBe(false);
    expect(isCanonicalBase64url('A')).toBe(false);
    expect(isCanonicalBase64url('AAAAA')).toBe(false);
    expect(isCanonicalBase64url('AAAAAAAAA')).toBe(false);
  });

  it.each(['QQ==', 'QUI=', 'QUJD=', 'AA=='])('refuses = padding: %s', (part) => {
    expect(isCanonicalBase64url(part)).toBe(false);
  });

  it('refuses standard base64 (+ and /) where base64url has - and _', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf, 0xfe]);
    const url = base64urlEncode(bytes);
    const standard = Buffer.from(bytes).toString('base64').replace(/=+$/, '');

    expect(url).toMatch(/[-_]/);
    expect(standard).toMatch(/[+/]/);
    expect(isCanonicalBase64url(url)).toBe(true);
    expect(isCanonicalBase64url(standard)).toBe(false);
  });

  it.each([' ', '\t', '\n', '\r', '.', '*', '%', '~', '!', '"', '\u0000', 'é', '\u{1F600}', 'Ａ'])(
    'refuses a character outside the alphabet (%j) in any position',
    (c) => {
      const part = 'QUJDREVG';
      for (let i = 0; i <= part.length; i++) {
        expect(isCanonicalBase64url(`${part.slice(0, i)}${c}${part.slice(i)}`)).toBe(false);
      }
      expect(isCanonicalBase64url(`${part.slice(0, -1)}${c}`)).toBe(false);
    },
  );

  it('refuses leading and trailing whitespace', () => {
    for (const ws of [' ', '\t', '\n', '\r\n']) {
      expect(isCanonicalBase64url(`${ws}QUJD`)).toBe(false);
      expect(isCanonicalBase64url(`QUJD${ws}`)).toBe(false);
    }
  });
});

describe('isCanonicalSessionId', () => {
  it('accepts every id encryptJson issues (2000 ids, payloads of many sizes), and each round-trips', () => {
    for (let i = 0; i < 2000; i++) {
      const id = encryptJson({ uuid: `u-${i}`, iat: i, pad: 'p'.repeat(i % 37) });

      expect(isCanonicalSessionId(id)).toBe(true);
      for (const part of id.split('.')) expect(roundTrips(part)).toBe(true);
      expect(decryptSessionJson(id)).toEqual({ uuid: `u-${i}`, iat: i, pad: 'p'.repeat(i % 37) });
    }
  });

  it('issues ids whose ciphertext part has each length modulo 4 that a byte string can have', () => {
    for (const mod of [0, 2, 3]) {
      const id = sessionIdWithCiphertextLengthMod(mod);
      expect(isCanonicalSessionId(id)).toBe(true);
    }
  });

  it('refuses every other spelling of the tag (always 22 characters, 4 unused bits), though it decrypts', () => {
    const payload = { uuid: 'tag-alias', iat: 1 };
    const id = encryptJson(payload);
    const [iv, tag, ct] = id.split('.');
    const aliases = lastCharacterAliases(tag);

    expect(tag).toHaveLength(22);
    expect(aliases).toHaveLength(15);
    for (const alias of aliases) {
      const aliasId = withPart(id, 1, alias);
      // The alias names the same bytes: a decoder that does not check the spelling decrypts it
      expect(decryptValue({ alg: 'A256GCM', iv, tag: alias, data: ct }, getKey())).toEqual(payload);

      expect(isCanonicalSessionId(aliasId)).toBe(false);
      expect(decryptSessionJson(aliasId)).toBeNull();
      expect(safeDecrypt(aliasId)).toBeNull();
    }
  });

  it.each([2, 3])('refuses every other spelling of a ciphertext part of length %i mod 4', (mod) => {
    const id = sessionIdWithCiphertextLengthMod(mod, { uuid: 'ct-alias' });
    const ct = id.split('.')[2];
    const aliases = lastCharacterAliases(ct);

    expect(aliases).toHaveLength(mod === 2 ? 15 : 3);
    for (const alias of aliases) {
      expect(decryptSessionJson(withPart(id, 2, alias))).toBeNull();
    }
    expect(decryptSessionJson(id)).toMatchObject({ uuid: 'ct-alias' });
  });

  it('decrypts nothing for the id with its last character flipped A↔B, whether or not that names the same bytes', () => {
    let sameBytes = 0;
    for (let i = 0; i < 300; i++) {
      const id = encryptJson({ uuid: `flip-${i}`, pad: 'q'.repeat(i % 11) });
      const ct = id.split('.')[2];
      const flipped = `${id.slice(0, -1)}${id.slice(-1) === 'A' ? 'B' : 'A'}`;
      if (Buffer.from(flipped.split('.')[2], 'base64url').equals(Buffer.from(ct, 'base64url'))) sameBytes++;

      expect(safeDecrypt(flipped)).toBeNull();
    }
    // Both cases occur: ciphertext parts of length 0 mod 4 have no unused bits, the others do
    expect(sameBytes).toBeGreaterThan(0);
    expect(sameBytes).toBeLessThan(300);
  });

  it('refuses a truncated tag, which Node would otherwise check as a shorter tag', () => {
    const id = encryptJson({ uuid: 'short-tag' });
    const tagBytes = Buffer.from(id.split('.')[1], 'base64url');

    for (const size of [4, 8, 12, 15]) {
      const shorter = withPart(id, 1, base64urlEncode(tagBytes.subarray(0, size)));
      expect(isCanonicalSessionId(shorter)).toBe(false);
      expect(decryptSessionJson(shorter)).toBeNull();
    }
  });

  it('refuses a nonce or tag of another length', () => {
    const id = encryptJson({ uuid: 'lengths' });

    expect(isCanonicalSessionId(withPart(id, 0, base64urlEncode(randomBytes(16))))).toBe(false);
    expect(isCanonicalSessionId(withPart(id, 0, base64urlEncode(randomBytes(8))))).toBe(false);
    expect(isCanonicalSessionId(withPart(id, 1, base64urlEncode(randomBytes(17))))).toBe(false);
  });

  it('refuses wrong part counts and empty parts', () => {
    const id = encryptJson({ uuid: 'parts' });
    const [iv, tag, ct] = id.split('.');

    for (const candidate of [
      '',
      '.',
      '..',
      '...',
      iv,
      `${iv}.${tag}`,
      `${id}.${ct}`,
      `${id}.`,
      `.${id}`,
      `${iv}..${ct}`,
      `.${tag}.${ct}`,
      `${iv}.${tag}.`,
      'made-up-session-id',
    ]) {
      expect(isCanonicalSessionId(candidate)).toBe(false);
      expect(decryptSessionJson(candidate)).toBeNull();
    }
  });

  it('refuses leading or trailing whitespace, = padding and standard base64 in any part', () => {
    const id = sessionIdWithCiphertextLengthMod(2);
    const [iv, tag, ct] = id.split('.');

    const candidates = [
      ` ${id}`,
      `${id} `,
      `${id}\n`,
      `\t${id}`,
      `${iv} .${tag}.${ct}`,
      `${iv}.${tag}==.${ct}`,
      `${iv}.${tag}.${ct}==`,
      `${iv}=.${tag}.${ct}`,
    ];
    for (const candidate of candidates) {
      expect(isCanonicalSessionId(candidate)).toBe(false);
      expect(decryptSessionJson(candidate)).toBeNull();
    }

    // The same bytes in standard base64, for ids that have a character it spells differently
    let checked = 0;
    for (let i = 0; i < 200 && checked < 20; i++) {
      const sample = encryptJson({ uuid: `std-${i}` });
      const standard = sample.replace(/-/g, '+').replace(/_/g, '/');
      if (standard === sample) continue;
      checked++;
      expect(isCanonicalSessionId(standard)).toBe(false);
      expect(decryptSessionJson(standard)).toBeNull();
    }
    expect(checked).toBe(20);
  });

  it('refuses a value that is not a string', () => {
    expect(isCanonicalSessionId(undefined as unknown as string)).toBe(false);
    expect(isCanonicalSessionId(42 as unknown as string)).toBe(false);
  });

  it('refuses a non-canonical id before it needs the key, so it never throws for a missing secret', () => {
    const id = encryptJson({ uuid: 'no-key' });
    const alias = withPart(id, 1, lastCharacterAliases(id.split('.')[1])[0]);
    delete process.env['MCP_SESSION_SECRET'];
    process.env['NODE_ENV'] = 'production';
    resetCachedKey();

    expect(decryptSessionJson(alias)).toBeNull();
    expect(decryptSessionJson('made-up-session-id')).toBeNull();
  });
});
