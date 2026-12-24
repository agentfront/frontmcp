import * as path from 'path';

import { runCmd } from '@frontmcp/utils';

import { fetchFromGit } from '../git';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), runCmd: jest.fn() }));

const tmpDir = path.join('/tmp', 'frontmcp-git-source');
const cloneDir = path.join(tmpDir, 'package');

function gitCalls(): string[][] {
  return (runCmd as jest.Mock).mock.calls.map(([, args]) => args as string[]);
}

describe('fetchFromGit', () => {
  beforeEach(() => {
    (runCmd as jest.Mock).mockReset();
    (runCmd as jest.Mock).mockResolvedValue(undefined);
  });

  it('clones the default branch shallowly when no ref is given', async () => {
    await expect(fetchFromGit('github:acme/demo-app', tmpDir)).resolves.toBe(cloneDir);

    expect(gitCalls()).toEqual([['clone', '--depth', '1', '--', 'https://github.com/acme/demo-app.git', cloneDir]]);
  });

  it.each([
    ['git://example.com/acme/demo-app#v1.0.0', 'git://example.com/acme/demo-app', 'v1.0.0'],
    ['github:acme/demo-app#release/1.x', 'https://github.com/acme/demo-app.git', 'release/1.x'],
    ['git+https://example.com/acme/demo-app.git#3f2a9c1', 'https://example.com/acme/demo-app.git', '3f2a9c1'],
    ['https://github.com/acme/demo-app#main', 'https://github.com/acme/demo-app', 'main'],
    ['github:acme/demo-app#demo-app@1.2.0', 'https://github.com/acme/demo-app.git', 'demo-app@1.2.0'],
    ['github:acme/demo-app#@acme/demo-app@1.2.0', 'https://github.com/acme/demo-app.git', '@acme/demo-app@1.2.0'],
    ['github:acme/demo-app#v1.0.0+build.1', 'https://github.com/acme/demo-app.git', 'v1.0.0+build.1'],
  ])('clones %s and checks out the ref after #', async (source, repository, committish) => {
    await fetchFromGit(source, tmpDir);

    expect(gitCalls()).toEqual([
      ['clone', '--no-checkout', '--', repository, cloneDir],
      ['-C', cloneDir, 'checkout', '--quiet', '--detach', committish, '--'],
    ]);
  });

  it("checks out a branch from the clone's remote when no tag or commit has its name", async () => {
    (runCmd as jest.Mock)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('pathspec did not match'))
      .mockResolvedValueOnce(undefined);

    await fetchFromGit('git://example.com/acme/demo-app#feature', tmpDir);

    expect(gitCalls()[2]).toEqual(['-C', cloneDir, 'checkout', '--quiet', '--detach', 'origin/feature', '--']);
  });

  it('names the ref when the repository has no tag, branch or commit by that name', async () => {
    (runCmd as jest.Mock)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('pathspec did not match'))
      .mockRejectedValueOnce(new Error('pathspec did not match'));

    await expect(fetchFromGit('git://example.com/acme/demo-app#v9', tmpDir)).rejects.toThrow(
      'The repository has no tag, branch or commit named "v9".',
    );
  });

  it.each(['semver:^1', 'path:packages/app', '--upload-pack=touch', '-b', '', 'v1 two', 'v1..v2', '@{1}'])(
    'refuses the ref "%s" before git runs',
    async (committish) => {
      await expect(fetchFromGit(`git://example.com/acme/demo-app#${committish}`, tmpDir)).rejects.toThrow(
        `Unsupported git ref "${committish}"`,
      );

      expect(runCmd).not.toHaveBeenCalled();
    },
  );
});
