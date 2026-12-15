import { resolvePartitionKey } from '../index';

describe("resolvePartitionKey with partitionBy: 'grantEntry'", () => {
  it('partitions workload callers by the entry their token was issued under', () => {
    const teamA = resolvePartitionKey('grantEntry', { sessionId: 's', userId: 'wag:a:agent', grantEntry: 'a' });
    const teamB = resolvePartitionKey('grantEntry', { sessionId: 's', userId: 'wag:b:agent', grantEntry: 'b' });
    expect(teamA).toBe('grant-entry:a');
    expect(teamB).toBe('grant-entry:b');
  });

  it('puts every caller without an entry in one shared partition, apart from every entry', () => {
    const person = resolvePartitionKey('grantEntry', { sessionId: 's', userId: 'dana' });
    expect(person).toBe('no-grant-entry');
    expect(resolvePartitionKey('grantEntry', { sessionId: 's', grantEntry: 'no-grant-entry' })).not.toBe(person);
  });
});
