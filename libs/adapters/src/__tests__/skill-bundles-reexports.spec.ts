import * as skillBundles from '@frontmcp/skill-bundles';

import * as adaptersSkills from '../skills';

describe('@frontmcp/adapters/skills re-exports @frontmcp/skill-bundles', () => {
  it('has the same names', () => {
    expect(Object.keys(adaptersSkills).sort()).toEqual(Object.keys(skillBundles).sort());
    expect(Object.keys(adaptersSkills)).toContain('compileSkilledBundleFromOpenApi');
  });

  it.each(Object.keys(skillBundles))('gives the same %s through both names', (name) => {
    expect((adaptersSkills as Record<string, unknown>)[name]).toBe((skillBundles as Record<string, unknown>)[name]);
  });

  it('makes a store and an error that are instances of the class of either name', () => {
    expect(new adaptersSkills.BundleStore()).toBeInstanceOf(skillBundles.BundleStore);
    expect(new skillBundles.MemoryAuditStore()).toBeInstanceOf(adaptersSkills.MemoryAuditStore);
    expect(new skillBundles.BundlePinnedError('1.0.0')).toBeInstanceOf(adaptersSkills.BundlePinnedError);
  });

  it('shares the DI token and the audit registration', () => {
    expect(adaptersSkills.SkillAuditWriterToken).toBe(skillBundles.SkillAuditWriterToken);

    adaptersSkills.setSkillAuditFactory(() => adaptersSkills);
    try {
      expect(skillBundles.hasSkillAuditFactory()).toBe(true);
    } finally {
      adaptersSkills.setSkillAuditFactory(undefined);
    }
  });
});
