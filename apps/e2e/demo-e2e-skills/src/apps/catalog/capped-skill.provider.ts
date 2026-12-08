import {
  ExternalSkillProviderBase,
  type ExternalSkillListOptions,
  type SkillContent,
  type SkillSearchResult,
} from '@frontmcp/sdk';

export const CAPPED_SKILL_COUNT = 120;

const PAGE_CAP = 100;

const stored: SkillContent[] = Array.from({ length: CAPPED_SKILL_COUNT }, (_, index) => {
  const name = `catalog-${String(index).padStart(3, '0')}`;
  return {
    id: name,
    name,
    description: `Catalog skill ${index}`,
    instructions: `Use catalog skill ${index}.`,
    tools: [],
  };
});

/** A read-only skill store that returns at most 100 skills a read, as hosted stores often cap their pages. */
export class CappedSkillProvider extends ExternalSkillProviderBase {
  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return stored.find((skill) => skill.id === skillId) ?? null;
  }

  protected async fetchSkills(options?: ExternalSkillListOptions): Promise<SkillContent[]> {
    const offset = options?.offset ?? 0;
    return stored.slice(offset, offset + Math.min(options?.limit ?? 50, PAGE_CAP));
  }

  protected async searchExternal(): Promise<SkillSearchResult[]> {
    return [];
  }

  protected async upsertSkill(): Promise<void> {
    return undefined;
  }

  protected async deleteSkill(): Promise<void> {
    return undefined;
  }

  protected async countExternal(): Promise<number> {
    return stored.length;
  }

  protected async existsExternal(skillId: string): Promise<boolean> {
    return stored.some((skill) => skill.id === skillId);
  }
}
