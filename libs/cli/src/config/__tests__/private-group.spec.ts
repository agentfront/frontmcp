import { hasOtherAccounts, isPrivateGroup } from '../private-group';

const alice = 'alice:x:1000:1000:Alice:/home/alice:/bin/sh';

describe('isPrivateGroup', () => {
  it.each([
    ['the number of the user', 1000, alice, 'alice:x:1000:'],
    ['the user as its one member', 1000, alice, '# groups\nalice:x:1000:alice\nteam:x:1005:alice,bob\n'],
    ['the number of the user, in a system without account files', 1000, '', ''],
    ['the name of the user', 1002, 'alice:x:1000:1002::/home/alice:/bin/sh', 'alice:x:1002:'],
  ])('is true for a group with %s', (_what, gid, passwd, group) => {
    expect(isPrivateGroup(gid, 1000, { passwd, group })).toBe(true);
  });

  it.each([
    ['another member', 1000, alice, 'alice:x:1000:alice,bob'],
    ['another user whose main group it is', 1000, `${alice}\nbob:x:1001:1000::/:/bin/sh`, 'alice:x:1000:'],
    ['another number and another name', 100, 'alice:x:1000:100::/:/bin/sh', 'users:x:100:'],
    ['no entry and another number', 1002, alice, ''],
  ])('is false for a group with %s', (_what, gid, passwd, group) => {
    expect(isPrivateGroup(gid, 1000, { passwd, group })).toBe(false);
  });

  it('takes the name alone where the number is not enough', () => {
    expect(isPrivateGroup(1000, 1000, { passwd: alice, group: '' }, false)).toBe(false);
    expect(isPrivateGroup(1000, 1000, { passwd: alice, group: 'staff:x:1000:' }, false)).toBe(false);
    expect(isPrivateGroup(1000, 1000, { passwd: alice, group: 'alice:x:1000:' }, false)).toBe(true);
  });
});

describe('hasOtherAccounts', () => {
  const files = { passwd: alice, group: 'alice:x:1000:' };

  it.each([
    ['there is no file of sources', undefined],
    ['the files are the one source', 'passwd: files\ngroup: files\nhosts: files dns\n'],
    ['systemd is beside them', 'passwd: files systemd\ngroup: files [SUCCESS=merge] systemd\ninitgroups: files\n'],
    ['another source stands in a comment', '# group: files ldap\ngroup: compat # sss\n'],
  ])('is false on Linux where %s', (_what, sources) => {
    expect(hasOtherAccounts({ ...files, sources }, 'linux')).toBe(false);
  });

  it.each(['passwd: files sss', 'group:\tfiles [NOTFOUND=continue] ldap', 'initgroups: files winbind'])(
    'is true with the source "%s"',
    (sources) => {
      expect(hasOtherAccounts({ ...files, sources }, 'linux')).toBe(true);
    },
  );

  it('is true on macOS, and where a line adds the accounts of NIS', () => {
    expect(hasOtherAccounts(files, 'darwin')).toBe(true);
    expect(hasOtherAccounts({ ...files, group: `${files.group}\n+:::` }, 'linux')).toBe(true);
  });
});
