import { Skill } from '@frontmcp/sdk';

/** An admin-only skill whose id differs from its name, at `skill://ops/runbook/SKILL.md`. */
@Skill({
  id: 'runbook_1',
  name: 'runbook',
  description: 'Operations runbook only admins may read',
  instructions: 'RUNBOOK-STEPS: restart the service, then confirm the health check.',
  skillPath: ['ops', 'runbook'],
  authorities: { roles: { any: ['admin'] } },
})
export class RunbookSkill {}

/** An agent-only skill whose id differs from its name, at `skill://ops/playbook/SKILL.md`. */
@Skill({
  id: 'playbook_1',
  name: 'playbook',
  description: 'Playbook served only to agents',
  instructions: 'PLAYBOOK-STEPS: follow the agent checklist.',
  skillPath: ['ops', 'playbook'],
  availableWhen: { surface: ['agent'] },
})
export class AgentPlaybookSkill {}
