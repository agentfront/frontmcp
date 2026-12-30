import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, App, type AgentLlmAdapter } from '@frontmcp/sdk';

const unusedModel: AgentLlmAdapter = { completion: async () => ({ content: '{}', finishReason: 'stop' }) };

/** Two apps, each with an agent of the id `greeter`. */
@Agent({
  id: 'greeter',
  name: 'greeter',
  inputSchema: {},
  outputSchema: z.object({ greeting: z.string() }),
  llm: { adapter: unusedModel },
})
class DanishGreeterAgent extends AgentContext {
  override async execute() {
    return { greeting: 'hej' };
  }
}

@Agent({
  id: 'greeter',
  name: 'greeter',
  inputSchema: {},
  outputSchema: z.object({ greeting: z.string() }),
  llm: { adapter: unusedModel },
})
class GreekGreeterAgent extends AgentContext {
  override async execute() {
    return { greeting: 'geia' };
  }
}

@App({ id: 'danish', name: 'Danish', agents: [DanishGreeterAgent] })
export class DanishApp {}

@App({ id: 'greek', name: 'Greek', agents: [GreekGreeterAgent] })
export class GreekApp {}
