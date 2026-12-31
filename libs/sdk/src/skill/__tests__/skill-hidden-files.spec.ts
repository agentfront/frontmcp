import { tmpdir } from 'node:os';

import { ensureDir, joinPath, mkdtemp, rm, symlink } from '@frontmcp/utils';

import { isHiddenFile } from '../skill-hidden-files';

describe('isHiddenFile', () => {
  let work: string;

  beforeAll(async () => {
    work = await mkdtemp(joinPath(tmpdir(), 'hidden-files-'));
    for (const dir of ['.agents/skill/docs', '.agents/skill/.private', '.local/refs/.drafts', 'shared']) {
      await ensureDir(joinPath(work, dir));
    }
    const link = (target: string, name: string) => symlink(joinPath(work, target), joinPath(work, name));
    await link('.agents/skill/.private', '.agents/skill/to-private');
    await link('.local/refs', '.agents/skill/to-outside');
    await link('shared', '.agents/skill/to-shared');
    await link('.agents/skill', 'alias');
    await link('.agents/skill/.private', 'back');
  });

  afterAll(() => rm(work, { recursive: true, force: true }));

  it.each([
    ['a folder of the skill', '.agents/skill/docs', false],
    ['a hidden folder of the skill', '.agents/skill/.private', true],
    ['a link in the skill to its hidden folder', '.agents/skill/to-private', true],
    ['a link in the skill that leads out, below a hidden name', '.agents/skill/to-outside', true],
    ['a link in the skill that leads out, below no hidden name', '.agents/skill/to-shared', false],
    ['a folder outside the skill, below a hidden name', '.local/refs', false],
    ['a folder outside the skill that is a link into its hidden folder', 'back', true],
    ['a hidden folder of the skill, by another path to the skill', 'alias/.private', true],
  ])('judges %s', async (_name, path, expected) => {
    expect(await isHiddenFile(joinPath(work, '.agents/skill'), joinPath(work, path))).toBe(expected);
  });
});
