import { ExternalSkillProviderBase, type ExternalSkillListOptions, type SkillContent } from '@frontmcp/sdk';

const SHARED_NOTES: SkillContent = {
  id: 'shared-notes',
  name: 'shared-notes',
  description: 'Notes served by the external store',
  instructions: 'SHARED-NOTES: read the team notes.',
  tools: [],
};

/** A read-only external store that serves one skill of its own. */
export class SharedNotesProvider extends ExternalSkillProviderBase {
  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return skillId === SHARED_NOTES.id ? SHARED_NOTES : null;
  }
  protected async fetchSkills(options?: ExternalSkillListOptions): Promise<SkillContent[]> {
    return [SHARED_NOTES].slice(options?.offset ?? 0);
  }
  protected async searchExternal() {
    return [];
  }
  protected async upsertSkill(): Promise<void> {
    return undefined;
  }
  protected async deleteSkill(): Promise<void> {
    return undefined;
  }
  protected async countExternal(): Promise<number> {
    return 1;
  }
  protected async existsExternal(skillId: string): Promise<boolean> {
    return skillId === SHARED_NOTES.id;
  }
}
