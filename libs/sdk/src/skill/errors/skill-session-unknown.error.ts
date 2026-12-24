// file: libs/sdk/src/skill/errors/skill-session-unknown.error.ts

import { PublicMcpError } from '../../errors';

/** The skills that limit a session's tool calls cannot be read or stored, so the session runs no tool (503, retryable). */
export class SkillSessionUnknownError extends PublicMcpError {
  constructor() {
    super(
      'The server cannot tell which skills are active in this session. Try again, or start a new session (initialize).',
      'SKILL_SESSION_UNKNOWN',
      503,
    );
  }
}
