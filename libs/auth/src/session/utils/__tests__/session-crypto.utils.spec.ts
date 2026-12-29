import { resetRuntimeContext } from '@frontmcp/utils';

import { SessionSecretRequiredError } from '../../../errors/auth-internal.errors';
import {
  decryptSessionJson,
  encryptJson,
  getKey,
  isSessionSecretConfigured,
  resetCachedKey,
  safeDecrypt,
} from '../session-crypto.utils';

/**
 * Session Crypto Utils Tests
 */

// Mock @frontmcp/utils — delegate all crypto to the real implementations and
// only override test-specific helpers (getMachineId, getEnv, isProduction).
// Per CLAUDE.md, tests must use the canonical crypto from @frontmcp/utils
// rather than reimplementing them with node:crypto.
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  getMachineId: jest.fn(() => 'test-machine-id-12345'),
  getEnv: (key: string) => process.env[key],
  isProduction: () => process.env['NODE_ENV'] === 'production',
}));

// Get reference to the mocked getMachineId after the mock is set up
const mockGetMachineId = jest.requireMock('@frontmcp/utils').getMachineId as jest.Mock;

describe('session-crypto.utils', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env['MCP_SESSION_SECRET'];
    delete process.env['NODE_ENV'];
    resetCachedKey();
    mockGetMachineId.mockReturnValue('test-machine-id-12345');
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // ------------------------------------------
  // getKey
  // ------------------------------------------
  describe('getKey', () => {
    it('should return a Uint8Array of 32 bytes', () => {
      const key = getKey();
      expect(key).toBeInstanceOf(Uint8Array);
      expect(key.length).toBe(32);
    });

    it('should use MCP_SESSION_SECRET when available', () => {
      process.env['MCP_SESSION_SECRET'] = 'my-secret-value';
      const key = getKey();
      expect(key).toBeInstanceOf(Uint8Array);
      expect(key.length).toBe(32);
    });

    it('should fall back to getMachineId() in non-production', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const key = getKey();
      expect(key).toBeInstanceOf(Uint8Array);
      expect(mockGetMachineId).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('should throw SessionSecretRequiredError in production without secret', () => {
      process.env['NODE_ENV'] = 'production';
      expect(() => getKey()).toThrow(SessionSecretRequiredError);
    });

    it('should throw in production when the secret is only whitespace', () => {
      process.env['NODE_ENV'] = 'production';
      process.env['MCP_SESSION_SECRET'] = '   ';

      expect(isSessionSecretConfigured()).toBe(false);
      expect(() => getKey()).toThrow(SessionSecretRequiredError);
    });

    it('should not throw in production when secret is set', () => {
      process.env['NODE_ENV'] = 'production';
      process.env['MCP_SESSION_SECRET'] = 'prod-secret';
      expect(() => getKey()).not.toThrow();
    });

    it('should cache the key on subsequent calls', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const key1 = getKey();
      const key2 = getKey();
      expect(key1).toBe(key2); // Same object reference
      warnSpy.mockRestore();
    });

    it('should produce different keys for different secrets', () => {
      process.env['MCP_SESSION_SECRET'] = 'secret-a';
      const keyA = getKey();
      resetCachedKey();
      process.env['MCP_SESSION_SECRET'] = 'secret-b';
      const keyB = getKey();
      expect(Buffer.from(keyA).equals(Buffer.from(keyB))).toBe(false);
    });

    it('should throw SessionSecretRequiredError in a distributed deployment without secret', () => {
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
      resetRuntimeContext();
      mockGetMachineId.mockClear();
      try {
        expect(() => getKey()).toThrow(SessionSecretRequiredError);
        expect(mockGetMachineId).not.toHaveBeenCalled();
      } finally {
        resetRuntimeContext();
      }
    });

    it('should use MCP_SESSION_SECRET in a distributed deployment', () => {
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
      process.env['MCP_SESSION_SECRET'] = 'distributed-secret';
      resetRuntimeContext();
      try {
        expect(getKey()).toHaveLength(32);
      } finally {
        resetRuntimeContext();
      }
    });

    it('should warn when falling back to machine ID', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      getKey();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('NOT SECURE FOR PRODUCTION'));
      warnSpy.mockRestore();
    });
  });

  // ------------------------------------------
  // resetCachedKey
  // ------------------------------------------
  describe('resetCachedKey', () => {
    it('should clear the cached key', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const key1 = getKey();
      resetCachedKey();

      // After reset, getMachineId is called again on next getKey()
      mockGetMachineId.mockReturnValue('different-machine-id');
      const key2 = getKey();

      // Keys derived from different machine IDs should differ
      expect(Buffer.from(key1).equals(Buffer.from(key2))).toBe(false);
      warnSpy.mockRestore();
    });
  });

  // ------------------------------------------
  // encryptJson / decryptSessionJson round-trip
  // ------------------------------------------
  describe('encryptJson / decryptSessionJson', () => {
    it('should round-trip a simple object', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const original = { nodeId: 'abc', authSig: 'sig123', uuid: 'uuid-1', iat: 1234567890 };
      const encrypted = encryptJson(original);
      const decrypted = decryptSessionJson(encrypted);
      expect(decrypted).toEqual(original);
      warnSpy.mockRestore();
    });

    it('should produce iv.tag.ct format', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const encrypted = encryptJson({ test: true });
      const parts = encrypted.split('.');
      expect(parts.length).toBe(3);
      parts.forEach((part) => expect(part.length).toBeGreaterThan(0));
      warnSpy.mockRestore();
    });

    it('should produce different ciphertext for same input (random IV)', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const obj = { data: 'same' };
      const e1 = encryptJson(obj);
      const e2 = encryptJson(obj);
      expect(e1).not.toBe(e2);
      warnSpy.mockRestore();
    });

    it('should round-trip a nested object', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const original = {
        user: { sub: 'user-1', roles: ['admin', 'user'] },
        metadata: { count: 42 },
      };
      const encrypted = encryptJson(original);
      const decrypted = decryptSessionJson(encrypted);
      expect(decrypted).toEqual(original);
      warnSpy.mockRestore();
    });
  });

  // ------------------------------------------
  // decryptSessionJson edge cases
  // ------------------------------------------
  describe('decryptSessionJson', () => {
    it('should return null for bad format (not 3 parts)', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      expect(decryptSessionJson('only-one-part')).toBeNull();
      expect(decryptSessionJson('two.parts')).toBeNull();
      expect(decryptSessionJson('four.parts.here.extra')).toBeNull();
      warnSpy.mockRestore();
    });

    it('should return null for empty parts', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      expect(decryptSessionJson('..')).toBeNull();
      expect(decryptSessionJson('a..')).toBeNull();
      expect(decryptSessionJson('.b.')).toBeNull();
      expect(decryptSessionJson('..c')).toBeNull();
      warnSpy.mockRestore();
    });
  });

  // ------------------------------------------
  // safeDecrypt
  // ------------------------------------------
  describe('safeDecrypt', () => {
    it('should return decrypted value for valid input', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const encrypted = encryptJson({ hello: 'world' });
      const result = safeDecrypt(encrypted);
      expect(result).toEqual({ hello: 'world' });
      warnSpy.mockRestore();
    });

    it('should return null for invalid ciphertext', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const result = safeDecrypt('invalid.cipher.text');
      expect(result).toBeNull();
      warnSpy.mockRestore();
    });

    it('should return null for garbled input', () => {
      expect(safeDecrypt('not-valid')).toBeNull();
    });

    it('should not throw for any input', () => {
      expect(() => safeDecrypt('')).not.toThrow();
      expect(() => safeDecrypt('a.b.c')).not.toThrow();
      expect(() => safeDecrypt('random-gibberish-value')).not.toThrow();
    });
  });
});
