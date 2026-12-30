import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, Tool, ToolContext, type AgentLlmAdapter } from '@frontmcp/sdk';

@Tool({
  name: 'shelve_book',
  description: 'Shelve a book by its 13-digit ISBN',
  inputSchema: { isbn: z.string().trim().length(13).describe('The 13-digit ISBN') },
})
class ShelveBookTool extends ToolContext {
  async execute(input: { isbn: string }) {
    return { shelved: input.isbn };
  }
}

/**
 * Mock LLM adapter: calls `shelve_book` with the arguments its input names, then answers with the tool
 * message it read, as `{ "read": "..." }`.
 */
const mockCataloguerAdapter: AgentLlmAdapter = {
  async completion(prompt) {
    const last = prompt.messages[prompt.messages.length - 1];
    if (last?.role === 'tool') {
      return { content: JSON.stringify({ read: last.content ?? '' }), finishReason: 'stop' };
    }
    const args = JSON.parse(prompt.messages[0]?.content ?? '{}') as Record<string, unknown>;
    return {
      content: null,
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'cataloguer-call', name: 'shelve_book', arguments: args }],
    };
  },
};

/** Cataloguer Agent: what its model reads when a tool refuses the arguments it sent. */
@Agent({
  id: 'cataloguer-agent',
  name: 'cataloguer-agent',
  description: 'An agent whose model shelves books',
  inputSchema: { isbn: z.unknown().describe('The ISBN argument the mock model sends') },
  outputSchema: z.object({ read: z.string() }),
  llm: { adapter: mockCataloguerAdapter },
  tools: [ShelveBookTool],
})
export class CataloguerAgent extends AgentContext {}

/** The same agent, running its tool without the tool flow. */
@Agent({
  id: 'direct-cataloguer',
  name: 'direct-cataloguer',
  description: 'An agent whose model shelves books, without the tool flow',
  inputSchema: { isbn: z.unknown().describe('The ISBN argument the mock model sends') },
  outputSchema: z.object({ read: z.string() }),
  llm: { adapter: mockCataloguerAdapter },
  tools: [ShelveBookTool],
  execution: { useToolFlow: false },
})
export class DirectCataloguerAgent extends AgentContext {}
