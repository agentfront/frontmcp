import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { RememberScopeNotAllowedError } from '../remember.errors';
import { RememberAccessorToken, RememberConfigToken } from '../remember.symbols';
import { MEMORY_TOOL_SCOPES, REMEMBER_SCOPE_DESCRIPTION, writableMemoryToolScopes } from './remember-scope.description';
import { rememberToolNames, type RememberToolNames } from './remember-tool-names';

/**
 * Input schema for the remember_this tool.
 */
export const rememberThisInputSchema = {
  key: z.string().min(1).describe('What to call this memory (e.g., "user_preference", "last_action")'),
  value: z.unknown().describe('The value to remember (any JSON-serializable data)'),
  scope: z.enum(MEMORY_TOOL_SCOPES).optional().describe(REMEMBER_SCOPE_DESCRIPTION),
  ttl: z.number().int().positive().optional().describe('Forget after this many whole seconds'),
  brand: z
    .enum(['preference', 'cache', 'state', 'conversation', 'custom'])
    .optional()
    .describe('Type hint for the stored value'),
};

/**
 * Output schema for the remember_this tool.
 */
export const rememberThisOutputSchema = z.object({
  success: z.boolean(),
  key: z.string(),
  scope: z.string(),
  expiresAt: z.number().optional(),
});

export type RememberThisInput = z.infer<z.ZodObject<typeof rememberThisInputSchema>>;

export type RememberThisOutput = z.infer<typeof rememberThisOutputSchema>;

export function rememberThisDescription(names: RememberToolNames = rememberToolNames()): string {
  return (
    `Remember something for later: store a value under a key that ${names.recall} can read back, in the scope you choose ` +
    '(this session by default; user scope for the signed-in user across sessions). It lasts until it is forgotten ' +
    'or its ttl runs out. ' +
    'Use this when the user asks you to remember preferences, settings, or any information they want to persist.'
  );
}

export function rememberThisToolMetadata(names: RememberToolNames = rememberToolNames()) {
  return {
    name: names.rememberThis,
    description: rememberThisDescription(names),
    inputSchema: rememberThisInputSchema,
    outputSchema: rememberThisOutputSchema,
    annotations: { readOnlyHint: false },
  };
}

/**
 * Tool to store a value in memory.
 * Enables LLM to remember things for later use.
 */
@Tool(rememberThisToolMetadata())
export default class RememberThisTool extends ToolContext {
  async execute(input: RememberThisInput): Promise<RememberThisOutput> {
    const remember = this.get(RememberAccessorToken);
    const config = this.get(RememberConfigToken);

    // Validate scope is allowed for tools; `global` is written only as `tools.global.write` allows this caller
    const scope = input.scope ?? 'session';
    const allowedScopes = writableMemoryToolScopes(config.tools, this.getAuthInfo());

    if (!allowedScopes.includes(scope)) {
      throw this.fail(new RememberScopeNotAllowedError(scope, allowedScopes));
    }

    const entry = await remember.set(input.key, input.value, {
      scope,
      ttl: input.ttl,
      brand: input.brand,
    });

    return {
      success: true,
      key: input.key,
      scope,
      expiresAt: entry.expiresAt,
    };
  }
}
