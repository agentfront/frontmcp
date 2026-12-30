import { ownStorePart, serverKeyPart, sessionKeysPrefix } from '../server-keys.utils';

describe('the part of a store key that names a server', () => {
  const info = { name: 'desk' };

  it('is there only under `future.storesPerServer`', () => {
    expect(ownStorePart({ info, future: { storesPerServer: true } })).toBe(serverKeyPart('desk'));
    expect(ownStorePart({ info, future: { storesPerServer: false } })).toBeUndefined();
    expect(ownStorePart({ info })).toBeUndefined();
    expect(ownStorePart(undefined)).toBeUndefined();
  });

  it('is the same for one name, and another for each other name', () => {
    expect(serverKeyPart('desk')).toMatch(/^[0-9a-f]{16}$/);
    expect(serverKeyPart('desk')).not.toBe(serverKeyPart('Desk'));
  });

  it('takes the place of the default prefix of the sessions, not of one that is set', () => {
    expect(sessionKeysPrefix(undefined, 'part')).toBe('mcp:part:');
    expect(sessionKeysPrefix('mcp:', 'part')).toBe('mcp:part:');
    expect(sessionKeysPrefix('team:', 'part')).toBe('team:');
  });
});
