import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { assertDashboardToolAccess } from '../auth/dashboard-access';
import { toolsListedToCaller } from '../shared/caller-listing';
import { containsText } from '../shared/name-filter';

/**
 * Input schema for the list-tools tool.
 */
export const listToolsInputSchema = {
  filter: z.string().optional().describe('Only tools whose name contains this text, ignoring case'),
  includePlugins: z.boolean().default(true).describe('Include tools from plugins'),
  includeSchemas: z.boolean().default(false).describe('Include input/output schemas in the response'),
};

export type ListToolsInput = z.output<z.ZodObject<typeof listToolsInputSchema>>;

/**
 * Output schema for the list-tools tool.
 */
export const listToolsOutputSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      fullName: z.string(),
      description: z.string().optional(),
      tags: z.array(z.string()).optional(),
      inputSchema: z.unknown().optional(),
      outputSchema: z.unknown().optional(),
    }),
  ),
  count: z.number(),
});

export type ListToolsOutput = z.output<typeof listToolsOutputSchema>;

/**
 * Tool to list the server's tools, as `tools/list` gives them to the caller: at the server's endpoint, and at that of each
 * app that uses the server's `auth`.
 */
@Tool({
  name: 'dashboard.list-tools',
  description:
    'List the tools of the FrontMCP server that you may use. Returns tool names, descriptions, and optionally schemas.',
  inputSchema: listToolsInputSchema,
  outputSchema: listToolsOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
})
export default class ListToolsTool extends ToolContext {
  async execute(input: ListToolsInput): Promise<ListToolsOutput> {
    assertDashboardToolAccess(this);

    const matches = input.filter ? containsText(input.filter) : () => true;
    const tools = (await toolsListedToCaller(this))
      .filter(({ entry }) => input.includePlugins || entry?.owner.kind !== 'plugin')
      .filter(({ listed, fullName }) => matches(listed.name) || matches(fullName))
      .map(({ entry, listed, fullName }) => ({
        name: listed.name,
        fullName,
        description: listed.description,
        tags: entry?.metadata.tags,
        ...(input.includeSchemas ? { inputSchema: listed.inputSchema, outputSchema: listed.outputSchema } : {}),
      }));

    return {
      tools,
      count: tools.length,
    };
  }
}
