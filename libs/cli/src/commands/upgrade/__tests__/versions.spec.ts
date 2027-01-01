import { EventEmitter } from 'events';

import {
  compareVersions,
  highestVersionIn,
  npmViewVersion,
  parseRange,
  resolveTargetVersion,
  UpgradeError,
} from '../versions';

jest.mock('../../../shared/tool-command', () => ({
  packageManagerCommand: (name: string, args: string[]) => ({ label: name, command: name, args }),
  spawnTool: jest.fn(),
}));

const { spawnTool } = jest.requireMock('../../../shared/tool-command') as { spawnTool: jest.Mock };

function fakeChild(stdout: string, exitCode: number, stderr = ''): EventEmitter {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  setImmediate(() => {
    child.stdout.emit('data', stdout);
    child.stderr.emit('data', stderr);
    child.emit('close', exitCode);
  });
  return child;
}

describe('compareVersions', () => {
  it('orders by major, minor and patch, and puts a pre-release before its release', () => {
    const ordered = ['1.9.0', '1.13.2', '1.14.0-rc.1', '1.14.0-rc.2', '1.14.0-rc.10', '1.14.0', '1.15.0', '2.0.0'];
    const shuffled = [...ordered].reverse().sort(compareVersions);
    expect(shuffled).toEqual(ordered);
    expect(compareVersions('1.14.0', '1.14.0')).toBe(0);
  });

  it('refuses a text that is not a version', () => {
    expect(() => compareVersions('latest', '1.0.0')).toThrow(UpgradeError);
  });
});

describe('parseRange', () => {
  it('reads exact, caret and tilde specs', () => {
    expect(parseRange('1.13.2')).toEqual({ prefix: '', version: '1.13.2' });
    expect(parseRange('^1.13.2')).toEqual({ prefix: '^', version: '1.13.2' });
    expect(parseRange('~1.14.0-rc.2')).toEqual({ prefix: '~', version: '1.14.0-rc.2' });
  });

  it('leaves other specs to the caller', () => {
    for (const spec of ['workspace:*', 'latest', '>=1.0.0', '1.x', 'file:../sdk', 'npm:other@1.0.0']) {
      expect(parseRange(spec)).toBeUndefined();
    }
  });
});

describe('resolveTargetVersion', () => {
  it('takes a version as is, without asking the registry', async () => {
    const lookup = jest.fn();
    await expect(resolveTargetVersion('1.15.0', lookup)).resolves.toBe('1.15.0');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('asks the registry for latest when nothing is requested, and for a named dist-tag', async () => {
    const lookup = jest.fn(async (_name: string, tag: string) => (tag === 'next' ? '1.16.0-rc.1' : '1.15.0'));
    await expect(resolveTargetVersion(undefined, lookup)).resolves.toBe('1.15.0');
    await expect(resolveTargetVersion('next', lookup)).resolves.toBe('1.16.0-rc.1');
    expect(lookup.mock.calls).toEqual([
      ['frontmcp', 'latest'],
      ['frontmcp', 'next'],
    ]);
  });

  it('takes a version, a range or a dist-tag, and asks the registry for nothing else', async () => {
    const lookup = jest.fn(async () => '1.16.0');
    await expect(resolveTargetVersion(' ^1.15.0 ', lookup)).resolves.toBe('1.16.0');
    for (const requested of ['file:../frontmcp', 'acme/frontmcp', 'npm:other', './frontmcp', 'next.tar.gz', '1.x.5']) {
      await expect(resolveTargetVersion(requested, lookup)).rejects.toThrow(
        `"${requested}" is not a version, a version range or a dist-tag of frontmcp.`,
      );
    }
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('fails when the registry knows no such version', async () => {
    await expect(resolveTargetVersion('nope', async () => '')).rejects.toThrow('no version of frontmcp for "nope"');
  });
});

describe('npmViewVersion', () => {
  it('runs npm view and takes the highest version a range matches', async () => {
    spawnTool.mockReturnValueOnce(fakeChild('[\n  "1.15.0",\n  "1.15.1"\n]\n', 0));
    await expect(npmViewVersion('/project')('frontmcp', '1.15')).resolves.toBe('1.15.1');
    expect(spawnTool).toHaveBeenCalledWith(
      { label: 'npm', command: 'npm', args: ['view', 'frontmcp@1.15', 'version', '--json'] },
      { cwd: '/project' },
    );
  });

  it('fails with what npm printed', async () => {
    spawnTool.mockReturnValueOnce(fakeChild('', 1, 'npm error 404 Not Found'));
    await expect(npmViewVersion('/project')('frontmcp', 'nope')).rejects.toThrow('npm error 404 Not Found');
  });

  it('reads a single version and empty output', () => {
    expect(highestVersionIn('"1.15.0"\n')).toBe('1.15.0');
    expect(highestVersionIn('')).toBe('');
  });

  it('takes the highest version whatever order the registry lists them in', () => {
    expect(highestVersionIn('["1.15.0", "1.14.9", "1.15.0-rc.1"]')).toBe('1.15.0');
  });
});
