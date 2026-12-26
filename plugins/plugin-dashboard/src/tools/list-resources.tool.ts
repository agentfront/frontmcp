import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { assertDashboardToolAccess } from '../auth/dashboard-access';
import { resourcesListedToCaller, resourceTemplatesListedToCaller } from '../shared/caller-listing';
import { containsText } from '../shared/name-filter';

/**
 * Input schema for the list-resources tool.
 */
export const listResourcesInputSchema = {
  filter: z.string().optional().describe('Only resources whose name or URI contains this text, ignoring case'),
  includeTemplates: z.boolean().default(true).describe('Include resource templates in the response'),
};

export type ListResourcesInput = z.output<z.ZodObject<typeof listResourcesInputSchema>>;

/**
 * Output schema for the list-resources tool.
 */
export const listResourcesOutputSchema = z.object({
  resources: z.array(
    z.object({
      name: z.string(),
      uri: z.string(),
      description: z.string().optional(),
      mimeType: z.string().optional(),
      isTemplate: z.boolean(),
    }),
  ),
  count: z.number(),
});

export type ListResourcesOutput = z.output<typeof listResourcesOutputSchema>;

/**
 * Tool to list the server's resources, as `resources/list` and `resources/templates/list` give them to the caller: at the
 * server's endpoint, and at that of each app that uses the server's `auth`.
 */
@Tool({
  name: 'dashboard.list-resources',
  description: 'List the resources and resource templates of the FrontMCP server that you may read.',
  inputSchema: listResourcesInputSchema,
  outputSchema: listResourcesOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
})
export default class ListResourcesTool extends ToolContext {
  async execute(input: ListResourcesInput): Promise<ListResourcesOutput> {
    assertDashboardToolAccess(this);

    const listed = await resourcesListedToCaller(this);
    const templates = input.includeTemplates ? await resourceTemplatesListedToCaller(this) : [];
    const matches = input.filter ? containsText(input.filter) : () => true;
    const resources = [
      ...listed.map(({ name, uri, description, mimeType }) => ({
        name,
        uri,
        description,
        mimeType,
        isTemplate: false,
      })),
      ...templates.map(({ name, uriTemplate, description, mimeType }) => ({
        name,
        uri: uriTemplate,
        description,
        mimeType,
        isTemplate: true,
      })),
    ].filter(({ name, uri }) => matches(name) || matches(uri));

    return {
      resources,
      count: resources.length,
    };
  }
}
