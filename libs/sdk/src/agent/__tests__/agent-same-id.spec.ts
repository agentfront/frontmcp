import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  Agent,
  AgentCallHook,
  AgentContext,
  App,
  FrontMcpInstance,
  LogLevel,
  Plugin,
  type DirectMcpServer,
  type FlowCtxOf,
} from '../../index';

/** Two apps may each have an agent with the same id: an `invoke_<agent>` tool runs the agent it belongs to. */

const answering = { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) };

function translatorOf(language: string) {
  @Agent({
    name: 'translator',
    description: `Translates to ${language}`,
    inputSchema: { text: z.string() },
    llm: { adapter: answering },
    swarm: { canSeeOtherAgents: true, visibleAgents: [`${language}_glossary`] },
  })
  class TranslatorAgent extends AgentContext {
    @AgentCallHook.Will('execute')
    noteRun() {
      hooksOf.push(language);
    }

    override async execute(input: { text: string }): Promise<never> {
      const { word } = (await this.invokeAgent(`${language}_glossary`, { text: input.text })) as { word: string };
      return { language, word } as never;
    }
  }

  @Agent({
    name: `${language}_glossary`,
    description: `The ${language} glossary`,
    inputSchema: { text: z.string() },
    llm: { adapter: answering },
  })
  class GlossaryAgent extends AgentContext {
    override async execute(input: { text: string }): Promise<never> {
      return { word: `${input.text} in ${language}` } as never;
    }
  }
  return [TranslatorAgent, GlossaryAgent];
}

/** The agents whose own hooks ran. */
const hooksOf: string[] = [];
/** The agent each run of `agents:call-agent` settled on, as a plugin's hook sees it. */
const seenByPlugin: string[] = [];

@Plugin({ name: 'watch-agents' })
class WatchAgentsPlugin {
  @AgentCallHook.Did('findAgent')
  async note(flowCtx: FlowCtxOf<'agents:call-agent'>) {
    seenByPlugin.push(flowCtx.state.required.agent.fullName);
  }
}

@App({ id: 'north', name: 'North', agents: translatorOf('danish') })
class NorthApp {}

@App({ id: 'south', name: 'South', agents: translatorOf('greek') })
class SouthApp {}

describe('agents of two apps with the same id', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'agent-same-id', version: '1.0.0' },
      apps: [NorthApp, SouthApp],
      plugins: [WatchAgentsPlugin],
      logging: { level: LogLevel.Off },
    });
  });

  beforeEach(() => {
    hooksOf.length = 0;
    seenByPlugin.length = 0;
  });

  afterAll(async () => {
    await server.dispose();
  });

  it.each([
    ['north', 'danish'],
    ['south', 'greek'],
  ])("%s.invoke_translator runs that app's agent, with its hooks and the peers it sees", async (app, language) => {
    const result = await server.callTool(`${app}.invoke_translator`, { text: 'bread' });

    expect(result.structuredContent).toEqual({ language, word: `bread in ${language}` });
    expect(hooksOf).toEqual([language]);
    expect(seenByPlugin).toEqual([`${app}.translator`, `${app}.${language}_glossary`]);
  });
});
