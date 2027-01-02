import { buildStorageKey, resolvePartitionKey, type PartitionKeyContext } from '../index';

describe('resolvePartitionKey', () => {
  const fullContext: PartitionKeyContext = {
    sessionId: 'sess-123',
    clientIp: '10.0.0.1',
    userId: 'user-456',
  };

  describe('undefined / global', () => {
    it('should return "global" when partitionBy is undefined', () => {
      expect(resolvePartitionKey(undefined, fullContext)).toBe('global');
    });

    it('should return "global" when partitionBy is "global"', () => {
      expect(resolvePartitionKey('global', fullContext)).toBe('global');
    });

    it('should return "global" when both partitionBy and context are undefined', () => {
      expect(resolvePartitionKey(undefined, undefined)).toBe('global');
    });
  });

  describe('ip strategy', () => {
    it('should return clientIp when available', () => {
      expect(resolvePartitionKey('ip', fullContext)).toBe('10.0.0.1');
    });

    it('should fall back to the authenticated user when clientIp is missing', () => {
      // Never the session id — the caller sets that (GHSA-p3qf-fcwm-35x4).
      expect(resolvePartitionKey('ip', { sessionId: 'sess-1', userId: 'user-1' })).toBe('user:user-1');
    });

    it('should use a bounded fallback bucket when there is no identity at all', () => {
      expect(resolvePartitionKey('ip', { sessionId: 'sess-1' })).toBe('ip:unresolved');
      expect(resolvePartitionKey('ip', undefined)).toBe('ip:unresolved');
    });
  });

  describe('session strategy', () => {
    it('should return sessionId', () => {
      expect(resolvePartitionKey('session', fullContext)).toBe('sess-123');
    });

    it('should return "anonymous" when context is undefined', () => {
      expect(resolvePartitionKey('session', undefined)).toBe('anonymous');
    });

    it('should fallback to the client IP for a caller without a session', () => {
      const keyAt = (clientIp: string) => resolvePartitionKey('session', { sessionId: 'anonymous', clientIp });
      expect(keyAt('203.0.113.7')).toBe(keyAt('203.0.113.7'));
      expect(keyAt('203.0.113.7')).not.toBe(keyAt('198.51.100.9'));
      expect(resolvePartitionKey('session', { sessionId: 'sess-1', clientIp: '203.0.113.7' })).toBe('sess-1');
    });
  });

  describe('userId strategy', () => {
    it('should return userId when available', () => {
      expect(resolvePartitionKey('userId', fullContext)).toBe('user-456');
    });

    it('should fallback to the client IP when userId is missing, in every session', () => {
      const first = resolvePartitionKey('userId', { sessionId: 'sess-1', clientIp: '203.0.113.7' });
      const second = resolvePartitionKey('userId', { sessionId: 'sess-2', clientIp: '203.0.113.7' });
      expect(first).toBe(second);
      expect(resolvePartitionKey('userId', { sessionId: 'sess-1', clientIp: '198.51.100.9' })).not.toBe(first);
      expect(resolvePartitionKey('userId', { sessionId: 'sess-1', userId: '203.0.113.7' })).not.toBe(first);
    });

    it('should fallback to the client IP without a user and a session', () => {
      const ctx = { sessionId: 'anonymous', clientIp: '203.0.113.7' };
      expect(resolvePartitionKey('userId', ctx)).toBe(
        resolvePartitionKey('userId', { sessionId: 'sess-1', clientIp: '203.0.113.7' }),
      );
      expect(resolvePartitionKey('userId', ctx)).not.toBe(
        resolvePartitionKey('userId', { ...ctx, clientIp: '198.51.100.9' }),
      );
    });

    it('should fallback to one bucket without a user and a client IP', () => {
      expect(resolvePartitionKey('userId', { sessionId: 'sess-1' })).toBe('anonymous');
    });

    it('should return "anonymous" when context is undefined', () => {
      expect(resolvePartitionKey('userId', undefined)).toBe('anonymous');
    });
  });

  describe('custom function', () => {
    it('should call the custom function with context', () => {
      const customFn = jest.fn().mockReturnValue('custom-key');
      const result = resolvePartitionKey(customFn, fullContext);

      expect(result).toBe('custom-key');
      expect(customFn).toHaveBeenCalledWith(fullContext);
    });

    it('should provide default context when context is undefined', () => {
      const customFn = jest.fn().mockReturnValue('fallback');
      resolvePartitionKey(customFn, undefined);

      expect(customFn).toHaveBeenCalledWith({ sessionId: 'anonymous' });
    });
  });

  describe('default case (unknown strategy)', () => {
    it('should return "global" for an unknown partition strategy', () => {
      // Cast to bypass TypeScript exhaustiveness check for coverage of the default branch
      const unknownStrategy = 'unknown-strategy' as unknown as 'ip';
      const result = resolvePartitionKey(unknownStrategy, fullContext);
      expect(result).toBe('global');
    });
  });
});

describe('buildStorageKey', () => {
  it('should join entity name and partition key', () => {
    expect(buildStorageKey('my-tool', 'user-123')).toBe('my-tool:user-123');
  });

  it('should append suffix when provided', () => {
    expect(buildStorageKey('my-tool', 'user-123', 'rl')).toBe('my-tool:user-123:rl');
  });

  it('should handle global partition key', () => {
    expect(buildStorageKey('my-tool', 'global', 'sem')).toBe('my-tool:global:sem');
  });
});
