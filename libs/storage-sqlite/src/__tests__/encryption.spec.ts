import { base64urlDecode, base64urlEncode } from '@frontmcp/utils';

import {
  decryptValue,
  deriveEncryptionKey,
  encryptValue,
  SqliteDecryptionError,
  SqliteEarlierValueError,
} from '../encryption';

describe('Encryption', () => {
  const secret = 'test-secret-key-for-encryption';
  let key: Uint8Array;

  beforeAll(() => {
    key = deriveEncryptionKey(secret);
  });

  describe('deriveEncryptionKey', () => {
    it('should derive a 32-byte key', () => {
      expect(key).toBeInstanceOf(Uint8Array);
      expect(key.length).toBe(32);
    });

    it('should derive the same key for the same secret', () => {
      const key2 = deriveEncryptionKey(secret);
      expect(Buffer.from(key).equals(Buffer.from(key2))).toBe(true);
    });

    it('should derive different keys for different secrets', () => {
      const key2 = deriveEncryptionKey('different-secret');
      expect(Buffer.from(key).equals(Buffer.from(key2))).toBe(false);
    });
  });

  describe('encrypt/decrypt round-trip', () => {
    it('should encrypt and decrypt a simple string', () => {
      const plaintext = 'hello world';
      const encrypted = encryptValue(key, plaintext);
      const decrypted = decryptValue(key, encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it('should encrypt and decrypt JSON', () => {
      const data = JSON.stringify({ user: 'alice', token: 'abc123', nested: { ok: true } });
      const encrypted = encryptValue(key, data);
      const decrypted = decryptValue(key, encrypted);
      expect(JSON.parse(decrypted)).toEqual({ user: 'alice', token: 'abc123', nested: { ok: true } });
    });

    it('should encrypt and decrypt empty string', () => {
      const encrypted = encryptValue(key, '');
      const decrypted = decryptValue(key, encrypted);
      expect(decrypted).toBe('');
    });

    it('should encrypt and decrypt unicode', () => {
      const text = 'Hello \u{1F600} World \u{1F30D}';
      const encrypted = encryptValue(key, text);
      const decrypted = decryptValue(key, encrypted);
      expect(decrypted).toBe(text);
    });

    it('should produce different ciphertext for same plaintext (random IV)', () => {
      const plaintext = 'same input';
      const e1 = encryptValue(key, plaintext);
      const e2 = encryptValue(key, plaintext);
      expect(e1).not.toBe(e2);
      // But both should decrypt to the same value
      expect(decryptValue(key, e1)).toBe(plaintext);
      expect(decryptValue(key, e2)).toBe(plaintext);
    });
  });

  describe('tamper detection', () => {
    it('should throw on invalid encrypted format', () => {
      expect(() => decryptValue(key, 'invalid')).toThrow('Invalid encrypted value format');
    });

    it('should throw when decrypting with wrong key', () => {
      const encrypted = encryptValue(key, 'secret data');
      const wrongKey = deriveEncryptionKey('wrong-secret');
      expect(() => decryptValue(wrongKey, encrypted)).toThrow();
    });

    it('should throw on tampered ciphertext', () => {
      const [iv, tag, ciphertext] = encryptValue(key, 'secret data').split(':');
      const bytes = base64urlDecode(ciphertext);
      // Flip bits, not base64 characters: the last character's padding bits can change without changing a byte.
      for (let index = 0; index < bytes.length; index++) {
        const tampered = Uint8Array.from(bytes);
        tampered[index] ^= 0x01;
        expect(() => decryptValue(key, [iv, tag, base64urlEncode(tampered)].join(':'))).toThrow();
      }
    });
  });
});

describe('a value bound to its row', () => {
  const key = deriveEncryptionKey('test-secret-key-for-encryption');
  const row = ['kv', 'user:1', 1_700_000_000_000] as const;

  it('opens for the row it was encrypted for, and is marked v2', () => {
    const encrypted = encryptValue(key, 'hello', row);
    expect(encrypted.startsWith('v2:')).toBe(true);
    expect(decryptValue(key, encrypted, row)).toBe('hello');
  });

  it.each([
    ['another table', ['events', 'user:1', 1_700_000_000_000]],
    ['another key', ['kv', 'user:2', 1_700_000_000_000]],
    ['another expiry', ['kv', 'user:1', null]],
    ['no row', undefined],
  ])('throws SqliteDecryptionError for %s', (_name, other) => {
    const encrypted = encryptValue(key, 'hello', row);
    expect(() => decryptValue(key, encrypted, other)).toThrow(SqliteDecryptionError);
  });

  it('a value without a row opens for no row, and the error names the option', () => {
    const attempt = () => decryptValue(key, encryptValue(key, 'hello'), row);
    expect(attempt).toThrow(SqliteEarlierValueError);
    expect(attempt).toThrow("encryption.earlierValues: 'rewrite'");
  });
});

describe('SqliteDecryptionError (#646)', () => {
  it('is thrown with an actionable message when the encryption secret changed', () => {
    const encrypted = encryptValue(deriveEncryptionKey('old-secret'), 'payload');
    const attempt = () => decryptValue(deriveEncryptionKey('new-secret'), encrypted);
    expect(attempt).toThrow(SqliteDecryptionError);
    expect(attempt).toThrow(/encryption secret/i);
  });
});
