/**
 * Tests for provider metadata types and schemas.
 */

import { ProviderScope } from '../metadata/provider.metadata.js';
import { providerMetadataSchema } from '../metadata/provider.schema.js';

describe('ProviderScope', () => {
  it('should have GLOBAL value', () => {
    expect(ProviderScope.GLOBAL).toBe('global');
  });

  it('should have CONTEXT value', () => {
    expect(ProviderScope.CONTEXT).toBe('context');
  });

  it('has only GLOBAL and CONTEXT: SESSION and REQUEST are removed (BC2-180)', () => {
    expect(Object.values(ProviderScope)).toEqual(['global', 'context']);
  });
});

describe('providerMetadataSchema', () => {
  describe('valid inputs', () => {
    it('should accept metadata without a name, which the token then provides', () => {
      const result = providerMetadataSchema.safeParse({});
      expect(result.success).toBe(true);
    });

    it('should accept minimal metadata with just name', () => {
      const result = providerMetadataSchema.safeParse({ name: 'TestProvider' });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.name).toBe('TestProvider');
      }
    });

    it('should accept full metadata', () => {
      const metadata = {
        name: 'FullProvider',
        scope: ProviderScope.CONTEXT,
        description: 'A test provider',
        id: 'full-provider-id',
      };

      const result = providerMetadataSchema.safeParse(metadata);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(metadata);
      }
    });

    it('should accept GLOBAL scope', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'GlobalProvider',
        scope: ProviderScope.GLOBAL,
      });
      expect(result.success).toBe(true);
    });

    it('should accept CONTEXT scope', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'ContextProvider',
        scope: ProviderScope.CONTEXT,
      });
      expect(result.success).toBe(true);
    });

    it('should handle undefined optional fields', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'OptionalProvider',
        scope: undefined,
        description: undefined,
        id: undefined,
      });
      expect(result.success).toBe(true);
    });
  });

  describe('invalid inputs', () => {
    it('should reject empty name', () => {
      const result = providerMetadataSchema.safeParse({ name: '' });
      expect(result.success).toBe(false);
    });

    it('should reject invalid scope', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'Provider',
        scope: 'INVALID',
      });
      expect(result.success).toBe(false);
    });

    it('should reject non-string name', () => {
      const result = providerMetadataSchema.safeParse({ name: 123 });
      expect(result.success).toBe(false);
    });

    it('should reject non-string description', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'Provider',
        description: 123,
      });
      expect(result.success).toBe(false);
    });

    it('should reject non-string id', () => {
      const result = providerMetadataSchema.safeParse({
        name: 'Provider',
        id: 123,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('removed scopes (BC2-180)', () => {
    it.each(['session', 'request'])('refuses %s, naming the entry and ProviderScope.CONTEXT', (scope) => {
      const result = providerMetadataSchema.safeParse({ name: 'OldProvider', scope });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe(
        "scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT",
      );
    });

    it('accepts CONTEXT, which replaces them', () => {
      expect(providerMetadataSchema.parse({ name: 'ContextProvider', scope: ProviderScope.CONTEXT }).scope).toBe(
        ProviderScope.CONTEXT,
      );
    });
  });
});
