import { Skill } from '@frontmcp/sdk';

/**
 * Fixture skills registered only when the server starts with `SKILLS_E2E_FIXTURES=1`, so the other skills e2es keep
 * the skill set they count on.
 *
 * The two `rotate-*` skills have the same searchable text, so a search scores them the same. The lower priority one is
 * registered first: only `priority` can put the other one ahead.
 */
const rotateKeys = {
  description: 'Rotate the vault signing keypairs of a tenant',
  instructions: 'Rotate the keypairs, then publish the new public halves.',
  tags: ['keypairs'],
};

@Skill({ name: 'rotate-keypairs-south', ...rotateKeys, priority: 1 })
export class RotateKeypairsSouthSkill {}

@Skill({ name: 'rotate-keypairs-north', ...rotateKeys, priority: 5 })
export class RotateKeypairsNorthSkill {}

/** A skill whose instructions are fetched from `url`, a SKILL.md that carries its own front matter. */
export function remoteInstructionsSkill(url: string) {
  @Skill({
    name: 'remote-runbook',
    description: 'A runbook whose instructions are fetched from a URL',
    instructions: { url },
  })
  class RemoteRunbookSkill {}
  return RemoteRunbookSkill;
}

/** The fixture skills for this process: none unless `SKILLS_E2E_FIXTURES=1`. */
export function fixtureSkills(): Array<new () => unknown> {
  if (process.env['SKILLS_E2E_FIXTURES'] !== '1') return [];
  const remoteUrl = process.env['SKILLS_E2E_REMOTE_SKILL_URL'];
  return [
    RotateKeypairsSouthSkill,
    RotateKeypairsNorthSkill,
    ...(remoteUrl ? [remoteInstructionsSkill(remoteUrl)] : []),
  ];
}
