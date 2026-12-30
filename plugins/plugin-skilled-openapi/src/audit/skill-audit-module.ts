import { hasSkillAuditFactory, setSkillAuditFactory } from '@frontmcp/sdk';
import * as skillAuditModule from '@frontmcp/skill-bundles';

/** Register the audit module so `skillsConfig.audit` works without `setSkillAuditFactory()`; a host's own is kept. */
export function registerSkillAuditModule(): void {
  if (!hasSkillAuditFactory()) setSkillAuditFactory(() => skillAuditModule);
}
