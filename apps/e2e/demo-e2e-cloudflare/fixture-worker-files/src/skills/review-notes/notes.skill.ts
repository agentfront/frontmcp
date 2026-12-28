import { skill } from '@frontmcp/sdk';

export const reviewNotesSkill = skill({
  name: 'review-notes',
  description: 'Keep notes on a review',
  instructions: { file: 'notes.md' },
});
