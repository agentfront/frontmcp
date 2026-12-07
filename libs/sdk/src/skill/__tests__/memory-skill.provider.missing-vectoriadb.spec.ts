// vectoriadb is an optional peer of @frontmcp/sdk (#1646): skill search without it names the package to install.
import type { SkillContent } from '../../common/interfaces';
import { MissingPackageError } from '../../errors/sdk.errors';
import { MemorySkillProvider } from '../providers/memory-skill.provider';

jest.mock('vectoriadb', () => {
  throw Object.assign(new Error("Cannot find module 'vectoriadb'"), { code: 'MODULE_NOT_FOUND' });
});

describe('skill search without vectoriadb installed', () => {
  it('names vectoriadb and how to install it on the first search', async () => {
    const provider = new MemorySkillProvider();
    await provider.addMany([
      { id: 'deploy', name: 'deploy', description: 'Deploy', tools: [] } as unknown as SkillContent,
    ]);

    await expect(provider.search('deploy')).rejects.toThrow(new MissingPackageError('vectoriadb', 'Skill search'));
  });
});
