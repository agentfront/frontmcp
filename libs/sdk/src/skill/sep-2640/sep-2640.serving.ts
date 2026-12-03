// file: libs/sdk/src/skill/sep-2640/sep-2640.serving.ts

/**
 * What a server serves of the MCP Skills extension (SEP-2640). Apart from the constants every server loads, so a
 * page's bundle of a server that serves no skill carries none of it.
 */

/** Per-skill limits hosts must accept and servers should not exceed (SEP-2640). */
export const SKILL_LIMITS = { files: 512, bytes: 16 * 1024 * 1024 } as const;

/**
 * Whether a scope serves skills as `skill://` resources (`skillsConfig.mcpResources`), which the extension's
 * methods and entries point at.
 */
export function servesSkillResources(scope: {
  readonly metadata?: { skillsConfig?: { mcpResources?: boolean } };
}): boolean {
  return scope.metadata?.skillsConfig?.mcpResources !== false;
}
