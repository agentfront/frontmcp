import { resolvePartitionKey } from '../partition-key.resolver';

describe("resolvePartitionKey('caller')", () => {
  it('keys a signed-in user on the user, whatever address it calls from', () => {
    const fromHome = resolvePartitionKey('caller', { sessionId: 's1', clientIp: '203.0.113.7', userId: 'u-1' });
    const fromWork = resolvePartitionKey('caller', { sessionId: 's2', clientIp: '198.51.100.9', userId: 'u-1' });

    expect(fromHome).toBe('user:u-1');
    expect(fromWork).toBe(fromHome);
  });

  it('keeps a user of one tenant apart from the same user id in another', () => {
    expect(resolvePartitionKey('caller', { sessionId: 's', userId: 'u-1', tenant: 'acme' })).not.toBe(
      resolvePartitionKey('caller', { sessionId: 's', userId: 'u-1', tenant: 'globex' }),
    );
  });

  it('keeps a user in a tenant apart from a user without one whose id has the tenant form', () => {
    const tenantUser = resolvePartitionKey('caller', { sessionId: 's', userId: 'bob', tenant: 'acme' });
    const lookalike = resolvePartitionKey('caller', { sessionId: 's', userId: '["acme","bob"]' });

    expect(tenantUser).toBe('~user:["acme","bob"]');
    expect(lookalike).toBe('user:["acme","bob"]');
  });

  it('keys an anonymous caller on its IP, never on the session id it chose', () => {
    expect(resolvePartitionKey('caller', { sessionId: 'fresh-each-time', clientIp: '203.0.113.7' })).toBe(
      '203.0.113.7',
    );
  });

  it('puts an anonymous caller without an address in the bounded shared bucket', () => {
    expect(resolvePartitionKey('caller', { sessionId: 'fresh-each-time' })).toBe('ip:unresolved');
  });

  it('never keys a user on a value an IP can equal', () => {
    expect(resolvePartitionKey('caller', { sessionId: 's', userId: '203.0.113.7' })).not.toBe('203.0.113.7');
  });
});
