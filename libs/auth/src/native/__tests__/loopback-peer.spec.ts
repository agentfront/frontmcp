import { isFromAnotherUser } from '../loopback-peer';

const mockReadFile = jest.fn();
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  readFile: (path: string) => mockReadFile(path),
}));

const mockEndianness = jest.fn();
jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), endianness: () => mockEndianness() }));

/** A connection of 127.0.0.1:5000 (1388) to the listener on port 8000 (1F40). */
const peer = { remoteAddress: '127.0.0.1', remotePort: 5000, localAddress: '127.0.0.1', localPort: 8000 };
const row = (local: string, remote: string, state: string, uid: number) =>
  `   1: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 4242 1 0000000000000000`;

describe('isFromAnotherUser()', () => {
  const { platform, getuid } = process;

  /** The answer on a system whose tables of connections hold these rows. */
  async function judged(
    tables: Record<string, string[]>,
    { os = 'linux', user = 1000, loginUser = '', socket = peer } = {},
  ) {
    Object.defineProperty(process, 'platform', { value: os });
    process.getuid = () => user;
    mockReadFile.mockImplementation(async (path: string) => {
      if (path === '/proc/self/loginuid' && loginUser) return loginUser;
      const rows = tables[path];
      if (!rows) throw new Error('EACCES');
      return ['  sl  local_address rem_address   st ...', ...rows].join('\n');
    });
    return isFromAnotherUser(socket);
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.getuid = getuid;
  });
  beforeEach(() => mockEndianness.mockReturnValue('LE'));

  it.each([
    ['its own user', 1000, false],
    ['root', 0, false],
    ['another user', 1001, true],
  ])('reads the user of the connection: %s', async (_whose, uid, expected) => {
    expect(await judged({ '/proc/net/tcp': [row('0100007F:1388', '0100007F:1F40', '01', uid)] })).toBe(expected);
    mockEndianness.mockReturnValue('BE');
    expect(await judged({ '/proc/net/tcp': [row('7F000001:1388', '7F000001:1F40', '01', uid)] })).toBe(expected);
  });

  it('counts the user who ran the program with sudo as its own', async () => {
    const tables = { '/proc/net/tcp': [row('0100007F:1388', '0100007F:1F40', '01', 1001)] };
    process.env['SUDO_UID'] = '1001';
    try {
      expect(await judged(tables)).toBe(false);
    } finally {
      delete process.env['SUDO_UID'];
    }
    expect(await judged(tables)).toBe(true);
  });

  it('counts the user who signed in to the machine as its own, whatever `su` made of the program', async () => {
    const tables = { '/proc/net/tcp': [row('0100007F:1388', '0100007F:1F40', '01', 1001)] };
    for (const user of [0, 1000]) {
      expect(await judged(tables, { user, loginUser: '1001\n' })).toBe(false);
      expect(await judged(tables, { user, loginUser: '1002\n' })).toBe(true);
    }
  });

  it('is false for a program of root that does not know who signed in', async () => {
    const tables = { '/proc/net/tcp': [row('0100007F:1388', '0100007F:1F40', '01', 1001)] };
    for (const loginUser of ['', '0', '4294967295']) expect(await judged(tables, { user: 0, loginUser })).toBe(false);
  });

  it('finds a browser that connects over an IPv6 socket', async () => {
    const mapped = (port: string) => `0000000000000000FFFF00000100007F:${port}`;
    const tables = (uid: number) => ({
      '/proc/net/tcp': [],
      '/proc/net/tcp6': [row(mapped('1388'), mapped('1F40'), '01', uid)],
    });
    expect(await judged(tables(1000))).toBe(false);
    expect(await judged(tables(1001))).toBe(true);
    const socket = { ...peer, remoteAddress: '::ffff:127.0.0.1', localAddress: '::ffff:127.0.0.1' };
    expect(await judged(tables(1001), { socket })).toBe(true);
    const asIpv4 = { '/proc/net/tcp': [row('0100007F:1388', '0100007F:1F40', '01', 1001)] };
    expect(await judged(asIpv4, { socket })).toBe(true);
  });

  it.each([
    ['::1', '00000000000000000000000001000000', '00000000000000000000000000000001'],
    ['fe80::1:2%lo', '000080FE000000000000000002000100', 'FE800000000000000000000000010002'],
    ['1:2:3:4:5:6:7:8', '02000100040003000600050008000700', '00010002000300040005000600070008'],
  ])('finds an IPv6 connection of %s in either byte order', async (address, little, big) => {
    const socket = { ...peer, remoteAddress: address, localAddress: address };
    for (const [order, written] of [
      ['LE', little],
      ['BE', big],
    ]) {
      mockEndianness.mockReturnValue(order);
      const tcp6 = [row(`${written}:1388`, `${written}:1F40`, '01', 1001)];
      expect(await judged({ '/proc/net/tcp6': tcp6 }, { socket })).toBe(true);
    }
  });

  it('takes the row of the connection itself: both addresses, both ports, and still open', async () => {
    const others = [
      row('0200007F:1388', '0100007F:1F40', '01', 1000),
      row('0100007F:1388', '0200007F:1F40', '01', 1000),
      row('0100007F:1388', '0200007F:1F40', '01', 0),
      row('0100007F:1389', '0100007F:1F40', '01', 1000),
      row('0100007F:1388', '0100007F:1F41', '01', 1000),
      row('0100007F:1388', '0100007F:1F40', '05', 0),
    ];
    expect(await judged({ '/proc/net/tcp': others })).toBe(true);
    expect(await judged({ '/proc/net/tcp': [...others, row('0100007F:1388', '0100007F:1F40', '01', 1000)] })).toBe(
      false,
    );
  });

  it('reads the tables again while they do not have the connection, and takes the first read that has it', async () => {
    for (const [uid, expected] of [
      [1000, false],
      [1001, true],
    ] as const) {
      let reads = 0;
      mockReadFile.mockImplementation(async (path: string) => {
        if (path !== '/proc/net/tcp') return '';
        return ++reads < 5 ? '' : row('0100007F:1388', '0100007F:1F40', '01', uid);
      });
      Object.defineProperty(process, 'platform', { value: 'linux' });
      process.getuid = () => 1000;
      expect(await isFromAnotherUser(peer)).toBe(expected);
      expect(reads).toBe(5);
    }
  });

  it('is true while the program is out of file handles', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    for (const user of [0, 1000]) {
      process.getuid = () => user;
      mockReadFile.mockRejectedValue(Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));
      expect(await isFromAnotherUser(peer)).toBe(true);
    }
  });

  it('is false where the system does not say whose a connection is', async () => {
    const ofAnother = row('0100007F:1389', '0100007F:1F40', '01', 1001);
    expect(await judged({ '/proc/net/tcp': [], '/proc/net/tcp6': [] })).toBe(false);
    expect(await judged({ '/proc/net/tcp': [ofAnother] })).toBe(false);
    expect(await judged({})).toBe(false);
    expect(await judged({}, { os: 'darwin' })).toBe(false);
    process.getuid = undefined;
    expect(await isFromAnotherUser(peer)).toBe(false);
  });
});
