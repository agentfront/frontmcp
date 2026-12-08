import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { RememberScopeNotAllowedError } from '../remember.errors';
import { RememberAccessorToken, RememberConfigToken } from '../remember.symbols';
import { UNTRUSTED_MEMORY_NOTE } from './remember-provenance';
import { allowedMemoryToolScopes, MEMORY_TOOL_SCOPES, REMEMBER_SCOPE_DESCRIPTION } from './remember-scope.description';
import { rememberToolNames, type RememberToolNames } from './remember-tool-names';

export const searchMemoriesInputSchema = {
  query: z.string().min(1).max(1000).describe('What to look for, in plain words'),
  scope: z.enum(MEMORY_TOOL_SCOPES).optional().describe(REMEMBER_SCOPE_DESCRIPTION),
  limit: z.number().int().positive().max(20).optional().describe('Maximum number of memories to return (default: 5)'),
};

export const searchMemoriesOutputSchema = z.object({
  results: z.array(z.object({ key: z.string(), value: z.unknown(), score: z.number() })),
  scope: z.string(),
  untrusted: z.boolean(),
});

export type SearchMemoriesInput = z.infer<z.ZodObject<typeof searchMemoriesInputSchema>>;

export type SearchMemoriesOutput = z.infer<typeof searchMemoriesOutputSchema>;

export function searchMemoriesToolMetadata(names: RememberToolNames = rememberToolNames()) {
  return {
    name: names.searchMemories,
    description:
      'Find remembered values by meaning rather than by key, closest first. ' +
      `Use ${names.recall} when you know the key. ` +
      UNTRUSTED_MEMORY_NOTE,
    inputSchema: searchMemoriesInputSchema,
    outputSchema: searchMemoriesOutputSchema,
    annotations: { readOnlyHint: true },
  };
}

/** Tool to search the caller's memory by meaning (the plugin's `semantic` option). */
@Tool(searchMemoriesToolMetadata())
export default class SearchMemoriesTool extends ToolContext {
  async execute(input: SearchMemoriesInput): Promise<SearchMemoriesOutput> {
    const scope = input.scope ?? 'session';
    const allowedScopes = allowedMemoryToolScopes(this.get(RememberConfigToken).tools?.allowedScopes);
    if (!allowedScopes.includes(scope)) {
      throw this.fail(new RememberScopeNotAllowedError(scope, allowedScopes));
    }

    const found = await this.get(RememberAccessorToken).search(input.query, { scope, limit: input.limit });
    return {
      results: found.map(({ key, value, score }) => ({ key, value, score: Number(score.toFixed(4)) })),
      scope,
      untrusted: true,
    };
  }
}
