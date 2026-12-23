import { sessionKeysPrefix } from '../server-keys.utils';

describe('sessionKeysPrefix', () => {
  it.each([undefined, '', 'mcp:'])('names the server in place of the default (%p)', (keyPrefix) => {
    expect(sessionKeysPrefix(keyPrefix, 'billing')).toBe('mcp:1194b2bc90eb7961:');
    expect(sessionKeysPrefix(keyPrefix, 'desk')).toBe('mcp:f79a773de4d1da3b:');
  });

  it('is the prefix a server sets, as it stands', () => {
    expect(sessionKeysPrefix('billing-mcp:', 'billing')).toBe('billing-mcp:');
  });
});
