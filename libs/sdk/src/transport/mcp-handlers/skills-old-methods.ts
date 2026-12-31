import type { FrontMcpLogger } from '../../common';

let warned = false;

/** Warns once per process that a client uses a method name of 1.x. */
export function warnOldSkillMethod(logger: FrontMcpLogger, method: string): void {
  if (warned) return;
  warned = true;
  logger.warn(
    `A client sent "${method}". The MCP methods skills/search and skills/load are now frontmcp/skills/search and ` +
      'frontmcp/skills/load, and the old names end with FrontMCP 2.x.',
  );
}
