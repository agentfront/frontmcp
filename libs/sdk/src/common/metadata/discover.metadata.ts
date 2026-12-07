import { internalZ as z } from '@frontmcp/lazy-zod';

import type { PromptType, ResourceType, ToolType } from '../interfaces';

/** One file `frontmcp discover` found: its path from the project root, and its default export. */
export interface DiscoveredEntry<T> {
  file: string;
  entry: T;
}

/**
 * What `frontmcp discover` generates for `@App({ discover })`: the default exports of the files under the tools,
 * resources and prompts folders, in path order, imported statically so every build target bundles them.
 */
export interface DiscoveredEntries {
  tools?: DiscoveredEntry<ToolType>[];
  resources?: DiscoveredEntry<ResourceType>[];
  prompts?: DiscoveredEntry<PromptType>[];
}

const discoveredListSchema = z.array(z.object({ file: z.string().min(1), entry: z.unknown() })).optional();

export const discoveredEntriesSchema = z.object({
  tools: discoveredListSchema,
  resources: discoveredListSchema,
  prompts: discoveredListSchema,
});
