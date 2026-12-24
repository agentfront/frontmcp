// file: libs/sdk/src/skill/skill-http.utils.ts

/**
 * Utilities for formatting skills for HTTP endpoints.
 *
 * These utilities provide formatted output for:
 * - /llm.txt - Compact skill summaries
 * - /llm_full.txt - Full skills with instructions and tool schemas
 * - /skills API - JSON responses
 */

import type { SkillContent, SkillEntry, ToolEntry } from '../common';
import type { SkillResources, SkillVisibility } from '../common/metadata/skill.metadata';
import type { FrontMcpContext } from '../context/frontmcp-context';
import type ToolRegistry from '../tool/tool.registry';
import {
  firstToolsByName,
  SKILLS_HTTP_SURFACE,
  skillToolsForCaller,
  skillToolsOfferedTo,
  type SkillToolsScope,
} from './skill-filter.helper';
import type { SkillLoadResult } from './skill-storage.interface';
import type { SkillRegistryInterface as SkillRegistryInterfaceType } from './skill.registry';

/**
 * Compact skill summary for /llm.txt endpoint.
 */
export interface CompactSkillSummary {
  name: string;
  description: string;
  tools?: string[];
  tags?: string[];
}

/**
 * Format skills for compact /llm.txt output.
 * Returns a plain text format suitable for LLM consumption.
 *
 * @param skills - Array of skill entries to format
 * @returns Formatted plain text string
 *
 * @example Output format
 * ```
 * # review-pr
 * Review a GitHub pull request
 * Tools: github_get_pr, github_add_comment
 * Tags: github, code-review
 *
 * ---
 *
 * # deploy-app
 * Deploy application to production
 * Tools: docker_build, k8s_apply
 * Tags: deployment, kubernetes
 * ```
 */
export function formatSkillsForLlmCompact(skills: SkillEntry[]): string {
  const parts: string[] = [];

  for (const skill of skills) {
    const lines: string[] = [];

    // Header with name
    lines.push(`# ${skill.name}`);

    // Description
    lines.push(skill.getDescription());

    // Tools (if any)
    const toolNames = skill.getToolNames();
    if (toolNames.length > 0) {
      lines.push(`Tools: ${toolNames.join(', ')}`);
    }

    // Tags (if any)
    const tags = skill.metadata.tags;
    if (tags && tags.length > 0) {
      lines.push(`Tags: ${tags.join(', ')}`);
    }

    // License (if any)
    if (skill.metadata.license) {
      lines.push(`License: ${skill.metadata.license}`);
    }

    parts.push(lines.join('\n'));
  }

  return parts.join('\n\n---\n\n');
}

/** The caller `/llm_full.txt` is made for. */
interface LlmFullCaller {
  scope: SkillToolsScope;
  context?: FrontMcpContext;
  authInfo?: Record<string, unknown>;
}

/**
 * Format skills with full instructions AND tool schemas for /llm_full.txt.
 * Loads full skill content and includes complete tool schemas.
 *
 * @param registry - Skill registry to load skills from
 * @param toolRegistry - Tool registry to get tool schemas
 * @param visibility - Optional visibility filter ('http' or 'both')
 * @param skills - The skills to format; defaults to every non-hidden skill in the registry
 * @param caller - The caller the document is for: a tool that is off, or that its `authorities` or `publicAccess` leave
 *   out of this caller's `tools/list`, is listed as missing. Without `authInfo` the caller is anonymous; without
 *   `caller` neither is judged.
 * @returns Formatted plain text with full skill details
 */
export async function formatSkillsForLlmFull(
  registry: SkillRegistryInterfaceType,
  toolRegistry: ToolRegistry,
  visibility: SkillVisibility = 'both',
  skills: readonly SkillEntry[] = registry.getSkills(false),
  caller?: LlmFullCaller,
): Promise<string> {
  return formatLoadedSkillsForLlmFull(
    await loadSkillsForLlmFull(registry, toolRegistry, visibility, skills, caller),
    toolRegistry,
  );
}

/** The skills {@link formatSkillsForLlmFull} prints, loaded, with their tools as the caller sees them. */
export async function loadSkillsForLlmFull(
  registry: SkillRegistryInterfaceType,
  toolRegistry: ToolRegistry,
  visibility: SkillVisibility,
  skills: readonly SkillEntry[],
  caller?: LlmFullCaller,
): Promise<SkillLoadResult[]> {
  const loadedSkills: SkillLoadResult[] = [];

  for (const skill of skills) {
    // Filter by visibility
    const skillVis = skill.metadata.visibility ?? 'both';
    if (visibility !== 'both') {
      if (visibility === 'http' && skillVis === 'mcp') continue;
      if (visibility === 'mcp' && skillVis === 'http') continue;
    }

    const loaded = await registry.loadSkill(skill.name);
    if (loaded) {
      // The document serves the MCP surface: a tool it doesn't offer is listed as missing, without its schema.
      loadedSkills.push(
        caller
          ? await skillToolsOfferedTo(caller.scope, loaded, {
              surface: SKILLS_HTTP_SURFACE,
              authInfo: caller.authInfo ?? {},
              context: caller.context,
            })
          : skillToolsForCaller(loaded, toolRegistry, undefined, SKILLS_HTTP_SURFACE),
      );
    }
  }

  return loadedSkills;
}

/** The text of `/llm_full.txt` for skills {@link loadSkillsForLlmFull} loaded. */
export function formatLoadedSkillsForLlmFull(loaded: readonly SkillLoadResult[], toolRegistry: ToolRegistry): string {
  return loaded
    .map(({ skill, availableTools, missingTools }) =>
      formatSkillForLLMWithSchemas(skill, availableTools, missingTools, toolRegistry),
    )
    .join('\n\n---\n\n');
}

/**
 * Format a skill with FULL tool schemas (input/output) - not just names.
 * Used by /llm_full.txt and enhanced loadSkill response.
 *
 * @param skill - The loaded skill content
 * @param availableTools - List of available tool names
 * @param missingTools - List of missing tool names
 * @param toolRegistry - Tool registry for schema lookup
 * @returns Formatted markdown string
 */
export function formatSkillForLLMWithSchemas(
  skill: SkillContent,
  availableTools: string[],
  missingTools: string[],
  toolRegistry: ToolRegistry,
): string {
  const parts: string[] = [];

  // Header
  parts.push(`# Skill: ${skill.name}`);
  parts.push('');
  parts.push(skill.description);
  parts.push('');

  // License and compatibility info
  if (skill.license) {
    parts.push(`**License:** ${skill.license}`);
    parts.push('');
  }
  if (skill.compatibility) {
    parts.push(`**Compatibility:** ${skill.compatibility}`);
    parts.push('');
  }

  // Warning if tools are missing
  if (missingTools.length > 0) {
    parts.push('> **Warning:** Some tools are not available:');
    parts.push(`> Missing: ${missingTools.join(', ')}`);
    parts.push('');
  }

  // Pre-index tool entries for O(1) lookup instead of O(n) per tool
  const toolEntryByName = firstToolsByName(toolRegistry.getTools(true));

  // Tools section WITH FULL SCHEMAS
  if (skill.tools.length > 0) {
    parts.push('## Tools');
    parts.push('');

    for (const tool of skill.tools) {
      const isAvailable = availableTools.includes(tool.name);
      const status = isAvailable ? '✓' : '✗';
      parts.push(`### [${status}] ${tool.name}`);

      if (tool.purpose) {
        parts.push(`**Purpose:** ${tool.purpose}`);
      }

      // Include full schema if tool is available
      if (isAvailable) {
        const toolEntry = toolEntryByName.get(tool.name);
        if (toolEntry) {
          const { inputSchema, outputSchema } = toolSchemasOf(toolEntry);

          if (inputSchema) {
            parts.push('');
            parts.push('**Input Schema:**');
            parts.push('```json');
            parts.push(JSON.stringify(inputSchema, null, 2));
            parts.push('```');
          }

          if (outputSchema) {
            parts.push('');
            parts.push('**Output Schema:**');
            parts.push('```json');
            parts.push(JSON.stringify(outputSchema, null, 2));
            parts.push('```');
          }
        }
      }
      parts.push('');
    }
  }

  // Parameters section
  if (skill.parameters && skill.parameters.length > 0) {
    parts.push('## Parameters');
    parts.push('');
    for (const param of skill.parameters) {
      const required = param.required ? ' (required)' : '';
      const desc = param.description ? `: ${param.description}` : '';
      parts.push(`- **${param.name}**${required}${desc}`);
    }
    parts.push('');
  }

  // Instructions
  parts.push('## Instructions');
  parts.push('');
  parts.push(skill.instructions);

  // Examples section
  if (skill.examples && skill.examples.length > 0) {
    parts.push('');
    parts.push('## Examples');
    parts.push('');
    for (const example of skill.examples) {
      parts.push(`### ${example.scenario}`);
      if (example.expectedOutcome) {
        parts.push(`Expected outcome: ${example.expectedOutcome}`);
      }
      parts.push('');
    }
  }

  return parts.join('\n');
}

/** The JSON Schemas of a tool, as `/llm_full.txt` prints them. */
export function toolSchemasOf(tool: ToolEntry): { inputSchema: Record<string, unknown> | null; outputSchema: unknown } {
  return {
    inputSchema: tool.getInputJsonSchema(),
    outputSchema: tool.getRawOutputSchema?.() ?? tool.rawOutputSchema,
  };
}

/**
 * Skill API response structure.
 */
export interface SkillApiResponse {
  id: string;
  name: string;
  description: string;
  tags: string[];
  tools: string[];
  parameters?: Array<{
    name: string;
    description?: string;
    required: boolean;
    type: string;
  }>;
  priority: number;
  visibility: SkillVisibility;
  license?: string;
  compatibility?: string;
  specMetadata?: Record<string, string>;
  allowedTools?: string;
  resources?: SkillResources;
  availableTools?: string[];
  missingTools?: string[];
  isComplete?: boolean;
}

/**
 * Convert a skill entry to a JSON-serializable summary.
 * Used by the /skills API endpoint.
 *
 * @param skill - The skill entry
 * @param loadResult - Optional load result with tool availability info
 * @returns JSON-serializable object
 */
export function skillToApiResponse(
  skill: SkillEntry,
  loadResult?: {
    availableTools: string[];
    missingTools: string[];
    isComplete: boolean;
  },
): SkillApiResponse {
  const result: SkillApiResponse = {
    id: skill.metadata.id ?? skill.metadata.name,
    name: skill.metadata.name,
    description: skill.getDescription(),
    tags: skill.metadata.tags ?? [],
    tools: skill.getToolNames(),
    parameters: skill.metadata.parameters?.map((p) => ({
      name: p.name,
      description: p.description,
      required: p.required ?? false,
      type: p.type ?? 'string',
    })),
    priority: skill.metadata.priority ?? 0,
    visibility: skill.metadata.visibility ?? 'both',
    license: skill.metadata.license,
    compatibility: skill.metadata.compatibility,
    specMetadata: skill.metadata.specMetadata,
    allowedTools: skill.metadata.allowedTools,
    resources: skill.metadata.resources,
  };

  if (loadResult) {
    result.availableTools = loadResult.availableTools;
    result.missingTools = loadResult.missingTools;
    result.isComplete = loadResult.isComplete;
  }

  return result;
}

/**
 * Filter skills by visibility for a given context.
 *
 * @param skills - Array of skill entries
 * @param context - The context requesting skills ('mcp' or 'http')
 * @returns Filtered array of skills visible in the given context
 */
export function filterSkillsByVisibility(skills: SkillEntry[], context: 'mcp' | 'http'): SkillEntry[] {
  return skills.filter((skill) => {
    const visibility = skill.metadata.visibility ?? 'both';
    if (visibility === 'both') return true;
    return visibility === context;
  });
}
