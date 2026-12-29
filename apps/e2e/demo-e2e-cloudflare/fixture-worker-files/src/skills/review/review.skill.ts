import { Skill, SkillContext } from '@frontmcp/sdk';

@Skill({
  name: 'review',
  description: 'Review a change',
  instructions: { file: './review.md' },
  resources: { references: './references', scripts: './scripts' },
})
export class ReviewSkill extends SkillContext {}
