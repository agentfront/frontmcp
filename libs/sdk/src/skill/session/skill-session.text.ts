// file: libs/sdk/src/skill/session/skill-session.text.ts

import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  createEmptySessionState,
  deserializeSessionState,
  serializeSessionState,
  type SkillSessionState,
} from './skill-session.types';

/** `SerializedSkillSessionState` with at least one active skill. Any other text is not taken for a state. */
const activeSkillsSchema = z.object({
  sessionId: z.string(),
  activeSkillId: z.string(),
  activeSkillName: z.string(),
  activeSkills: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        allowedTools: z.array(z.string()),
        requiredTools: z.array(z.string()),
        activatedAt: z.number(),
      }),
    )
    .min(1),
  allowedTools: z.array(z.string()),
  requiredTools: z.array(z.string()),
  policyMode: z.enum(['strict', 'approval', 'permissive']),
  startedAt: z.number(),
  approvedTools: z.array(z.string()),
  deniedTools: z.array(z.string()),
  toolCallCount: z.number(),
  strictAllowlist: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** The active skills of a session as text, to keep outside this process; empty when no skill is active. */
export function activeSkillsText(state: SkillSessionState): string {
  return state.activeSkills.size > 0 ? JSON.stringify(serializeSessionState(state)) : '';
}

/** The state that {@link activeSkillsText} wrote. @throws for any other text */
export function parseActiveSkills(sessionId: string, text: string): SkillSessionState {
  if (text === '') return createEmptySessionState(sessionId);
  return deserializeSessionState(activeSkillsSchema.parse(JSON.parse(text)));
}
