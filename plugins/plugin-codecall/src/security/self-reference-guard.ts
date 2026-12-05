// file: plugins/plugin-codecall/src/security/self-reference-guard.ts

import { SelfReferenceError } from '../errors/tool-call.errors';

/**
 * HARDCODED list of CodeCall plugin tool names that MUST be blocked from self-reference.
 *
 * SECURITY: This list is NOT configurable to prevent bypass attempts.
 * Any tool with the 'codecall.' prefix (its tools since 2.0) or the 'codecall:' prefix (1.x) is blocked.
 */
const CODECALL_TOOL_PREFIX = 'codecall.';

/** Every prefix that marks a CodeCall tool: 2.0's `codecall.` and 1.x's `codecall:`, which a stored run may still name. */
const CODECALL_TOOL_PREFIXES: readonly string[] = Object.freeze([CODECALL_TOOL_PREFIX, 'codecall:']);

/**
 * Explicitly blocked tool names for additional safety.
 * Even if a tool doesn't have the prefix, these are always blocked.
 */
const BLOCKED_CODECALL_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(['codecall.search', 'codecall.describe', 'codecall.execute', 'codecall.invoke']),
);

/**
 * Check if a tool name is a CodeCall plugin tool that should be blocked.
 *
 * SECURITY: This is the FIRST check in callTool before ANY other processing.
 * It prevents:
 * - Recursive execution attacks (codecall.execute calling itself)
 * - Privilege escalation via nested tool calls
 * - Resource exhaustion through self-invocation loops
 *
 * @param toolName - The name of the tool being called
 * @returns true if the tool is a blocked CodeCall tool
 */
export function isBlockedSelfReference(toolName: string): boolean {
  // Normalize tool name (case-insensitive check for prefix)
  const normalizedName = toolName.toLowerCase().trim();

  // Check for the codecall. and codecall: prefixes
  if (CODECALL_TOOL_PREFIXES.some((prefix) => normalizedName.startsWith(prefix))) {
    return true;
  }

  // Check explicit blocklist
  if (BLOCKED_CODECALL_TOOLS.has(toolName)) {
    return true;
  }

  return false;
}

/**
 * Assert that a tool call is not a self-reference.
 * Throws SelfReferenceError if the tool is blocked.
 *
 * SECURITY: This function MUST be called at the very start of callTool,
 * before any other validation or processing.
 *
 * @param toolName - The name of the tool being called
 * @throws SelfReferenceError if the tool is a blocked CodeCall tool
 */
export function assertNotSelfReference(toolName: string): void {
  if (isBlockedSelfReference(toolName)) {
    throw new SelfReferenceError(toolName);
  }
}

/**
 * Get the list of blocked tool patterns for documentation/testing.
 * This is informational only - the actual blocking uses isBlockedSelfReference().
 */
export function getBlockedPatterns(): { prefix: string; prefixes: readonly string[]; explicit: readonly string[] } {
  return {
    prefix: CODECALL_TOOL_PREFIX,
    prefixes: CODECALL_TOOL_PREFIXES,
    explicit: Array.from(BLOCKED_CODECALL_TOOLS),
  };
}
