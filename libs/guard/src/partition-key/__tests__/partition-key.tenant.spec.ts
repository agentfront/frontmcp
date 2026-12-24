import { resolvePartitionKey } from '../index';

describe('resolvePartitionKey with a tenant (#1630)', () => {
  it('keeps the userId partition of a caller without a tenant as before', () => {
    expect(resolvePartitionKey('userId', { sessionId: 's', userId: 'alice' })).toBe('alice');
  });

  it('gives the same user in two tenants two userId partitions', () => {
    const acme = resolvePartitionKey('userId', { sessionId: 's', userId: 'alice', tenant: 'acme' });
    const globex = resolvePartitionKey('userId', { sessionId: 's', userId: 'alice', tenant: 'globex' });

    expect(acme).not.toBe(globex);
    expect(acme).not.toBe('alice');
  });

  it("names a user in a tenant alike for 'caller' and, where no address is known, for 'ip'", () => {
    const alice = { sessionId: 's', userId: 'alice', tenant: 'acme' };

    expect(resolvePartitionKey('ip', alice)).toBe('~user:["acme","alice"]');
    expect(resolvePartitionKey('caller', alice)).toBe('~user:["acme","alice"]');
    expect(resolvePartitionKey('ip', { ...alice, clientIp: '10.0.0.1' })).toBe('10.0.0.1');
  });

  it("partitions by the caller's tenant, and puts callers without one in one shared partition", () => {
    expect(resolvePartitionKey('tenant', { sessionId: 's', userId: 'alice', tenant: 'acme' })).toBe('tenant:acme');
    expect(resolvePartitionKey('tenant', { sessionId: 's', userId: 'bob', tenant: 'acme' })).toBe('tenant:acme');
    expect(resolvePartitionKey('tenant', { sessionId: 's', userId: 'alice' })).toBe('no-tenant');
  });

  it('never puts a tenant of any name in the bucket of callers without one', () => {
    const withoutTenant = resolvePartitionKey('tenant', { sessionId: 's', userId: 'alice' });

    for (const tenant of ['unresolved', 'no-tenant', '']) {
      expect(resolvePartitionKey('tenant', { sessionId: 's', userId: 'bob', tenant })).not.toBe(withoutTenant);
    }
  });

  it('keeps every user id without a tenant as its partition, as before', () => {
    for (const userId of ['alice', '~bob', '~["acme","alice"]', '~~x']) {
      expect(resolvePartitionKey('userId', { sessionId: 's', userId })).toBe(userId);
    }
  });
});
