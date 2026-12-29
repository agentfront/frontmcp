import { chosenKeyPrefix, serverKeyPart, sessionKeysPrefix } from '../server-keys.utils';

describe('serverKeyPart', () => {
  it('is 16 hex digits for any name, so a name adds no separator, pattern or cluster hash tag to a key', () => {
    const names = ['desk', 'Desk', 'desk ', '', 'a:b', 'mcp:*', '{desk}', 'Büro 🏢', '\ud800', 'n'.repeat(10_000)];
    const parts = names.map(serverKeyPart);

    expect(parts.every((part) => /^[0-9a-f]{16}$/.test(part))).toBe(true);
    expect(new Set(parts).size).toBe(names.length);
  });
});

describe('chosenKeyPrefix', () => {
  it.each([
    [undefined, undefined],
    ['mcp:', undefined],
    ['', ''],
    ['desk:', 'desk:'],
    ['{desk}:', '{desk}:'],
  ])('of %j is %j', (keyPrefix, chosen) => {
    expect(chosenKeyPrefix(keyPrefix)).toBe(chosen);
  });
});

describe('sessionKeysPrefix', () => {
  it.each([undefined, '', 'mcp:'])('names the server in place of the default (%p)', (keyPrefix) => {
    expect(sessionKeysPrefix(keyPrefix, 'billing')).toBe('mcp:1194b2bc90eb7961:');
    expect(sessionKeysPrefix(keyPrefix, 'desk')).toBe('mcp:f79a773de4d1da3b:');
  });

  it('is the prefix a server sets, as it stands', () => {
    expect(sessionKeysPrefix('billing-mcp:', 'billing')).toBe('billing-mcp:');
  });
});
