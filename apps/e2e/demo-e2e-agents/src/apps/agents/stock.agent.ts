import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, OpenAIAdapter, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'stock:count', description: 'Counts the copies of a book', inputSchema: {} })
class CountStockTool extends ToolContext {
  async execute() {
    return { copies: 3 };
  }
}

interface ChatRequest {
  tools?: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content?: string | null }>;
}

/** A client of a provider that refuses a function name with other characters than letters, digits, `_` and `-`. */
const strictClient = {
  chat: {
    completions: {
      create: async ({ tools = [], messages }: ChatRequest) => {
        const [name] = tools.map((tool) => tool.function.name);
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name ?? '')) throw new Error(`Invalid 'tools[0].function.name': ${name}`);
        const answer = messages.find(({ role }) => role === 'tool');
        const message = answer
          ? { role: 'assistant', content: JSON.stringify({ offered: name, read: answer.content }) }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'count-1', type: 'function', function: { name, arguments: '{}' } }],
            };
        return { choices: [{ message, finish_reason: answer ? 'stop' : 'tool_calls' }] };
      },
    },
  },
};

/** Its tool has a name that OpenAI does not take. */
@Agent({
  id: 'stock-agent',
  name: 'stock-agent',
  description: 'An agent whose model counts books through the OpenAI adapter',
  inputSchema: {},
  outputSchema: z.object({ offered: z.string(), read: z.string() }),
  llm: { adapter: new OpenAIAdapter({ model: 'mock', client: strictClient as never }) },
  tools: [CountStockTool],
})
export class StockAgent extends AgentContext {}
