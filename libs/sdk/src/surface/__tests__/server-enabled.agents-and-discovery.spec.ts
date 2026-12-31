/**
 * `enabled` beyond the list and call flows: the tools, resources and prompts an `@Agent` declares (run through its
 * private scope, or directly with `execution.useToolFlow: false`), the tools a loaded skill names, and the widget page
 * of a tool. Each answers to its own switch and to the one the server's `enabled` maps it to.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  Agent,
  AgentContext,
  App,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
  type EnabledEntryRef,
  type EnabledSource,
} from '../../common';

const ran: string[] = [];

class Switch implements EnabledSource {
  on = false;
  get(): boolean {
    return this.on;
  }
  subscribe(): () => void {
    return () => undefined;
  }
}

const betaSwitch = new Switch();

/** The server's map: the archive feature is off. */
const serverEnabled = (entry: EnabledEntryRef) =>
  entry.name.startsWith('archive_') || entry.uri?.startsWith('archive://') === true ? false : undefined;

@Tool({ name: 'notes_add', inputSchema: { noteText: z.string().optional() }, ui: { template: '<b>notes</b>' } })
class NotesAddTool extends ToolContext {
  async execute(_input: { noteText?: string }) {
    ran.push('notes_add');
    return { added: true };
  }
}

@Tool({
  name: 'beta_report',
  inputSchema: { betaQuarter: z.number().optional() },
  enabled: betaSwitch,
  ui: { template: '<b>beta</b>' },
})
class BetaReportTool extends ToolContext {
  async execute(_input: { betaQuarter?: number }) {
    ran.push('beta_report');
    return { report: 'beta' };
  }
}

@Tool({ name: 'archive_export', inputSchema: { archiveFormat: z.string().optional() } })
class ArchiveExportTool extends ToolContext {
  async execute(_input: { archiveFormat?: string }) {
    ran.push('archive_export');
    return { exported: true };
  }
}

@Resource({ name: 'archive', uri: 'archive://latest' })
class ArchiveResource extends ResourceContext {
  async execute(uri: string) {
    ran.push('archive');
    return { contents: [{ uri, text: 'archive' }] };
  }
}

@Resource({ name: 'today', uri: 'notes://today' })
class TodayResource extends ResourceContext {
  async execute(uri: string) {
    ran.push('today');
    return { contents: [{ uri, text: 'today' }] };
  }
}

@Prompt({ name: 'archive_summary', arguments: [] })
class ArchiveSummaryPrompt extends PromptContext {
  async execute() {
    ran.push('archive_summary');
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'archive' } }] };
  }
}

/** A model that calls the tool its input names, then answers with what that tool gave it. */
function modelCallingTheNamedTool(): AgentLlmAdapter {
  return {
    completion: async (prompt) => {
      const last = prompt.messages[prompt.messages.length - 1];
      if (last?.role === 'tool') return { content: JSON.stringify({ read: last.content }), finishReason: 'stop' };
      const request = JSON.parse(prompt.messages[0]?.content ?? '{}') as { tool: string; args?: object };
      return {
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call', name: request.tool, arguments: (request.args ?? {}) as Record<string, unknown> }],
      };
    },
  };
}

const agentInput = { tool: z.string(), args: z.record(z.string(), z.unknown()).optional() };
const agentEntries = {
  tools: [NotesAddTool, BetaReportTool, ArchiveExportTool],
  resources: [ArchiveResource, TodayResource],
  prompts: [ArchiveSummaryPrompt],
};

@Agent({
  name: 'clerk',
  description: 'Keeps the notes',
  inputSchema: agentInput,
  llm: { adapter: modelCallingTheNamedTool() },
  ...agentEntries,
})
class ClerkAgent extends AgentContext {}

@Agent({
  name: 'clerk_direct',
  description: 'Keeps the notes, calling its tools directly',
  inputSchema: agentInput,
  llm: { adapter: modelCallingTheNamedTool() },
  ...agentEntries,
  execution: { useToolFlow: false },
})
class ClerkDirectAgent extends AgentContext {}

@Skill({
  name: 'weekly-notes',
  description: 'Write the weekly notes',
  instructions: 'Add a note, then the beta report, then export the archive.',
  tools: ['notes_add', 'beta_report', 'archive_export'],
})
class WeeklyNotesSkill extends SkillContext {}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [NotesAddTool, BetaReportTool, ArchiveExportTool],
  skills: [WeeklyNotesSkill],
  agents: [ClerkAgent, ClerkDirectAgent],
})
class DeskApp {}

describe("enabled for agents' entries, skills and widgets", () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'enabled-agents-discovery', version: '1.0.0' },
      apps: [DeskApp],
      enabled: serverEnabled,
      skillsConfig: { enabled: true },
    });
  });

  afterAll(async () => {
    await disposeServers([server]);
  });

  beforeEach(() => {
    ran.length = 0;
    betaSwitch.on = false;
  });

  const ask = async (method: string, params: Record<string, unknown>) =>
    (await rpc20260728(server.handler, method, params)).message as { result?: Record<string, unknown> };

  /** What an agent's model read back after calling one tool. */
  const throughAgent = async (agent: string, tool: string, args: Record<string, unknown> = {}) =>
    JSON.stringify(await ask('tools/call', { name: `invoke_${agent}`, arguments: { tool, args } }));

  describe.each(['clerk', 'clerk_direct'])('the tools of agent %s', (agent) => {
    it('run when they are on', async () => {
      await throughAgent(agent, 'notes_add');

      expect(ran).toEqual(['notes_add']);
    });

    it('tell the model they are turned off while their own switch is off, and run once it is on', async () => {
      expect(await throughAgent(agent, 'beta_report')).toContain('is turned off');
      betaSwitch.on = true;
      await throughAgent(agent, 'beta_report');

      expect(ran).toEqual(['beta_report']);
    });

    it("tell the model they are turned off when the server's enabled turns them off", async () => {
      expect(await throughAgent(agent, 'archive_export')).toContain('is turned off');
      expect(ran).toEqual([]);
    });
  });

  it("gives an agent's model no resource or prompt that the server's enabled turns off", async () => {
    await throughAgent('clerk', 'read_resource', { uri: 'archive://latest' });
    await throughAgent('clerk', 'get_prompt', { name: 'archive_summary' });
    const listed = await throughAgent('clerk', 'list_resources');

    expect(ran).toEqual([]);
    expect(listed).toContain('notes://today');
    expect(listed).not.toContain('archive://latest');
  });

  it('reports a tool that is off as missing from a loaded skill, without its schema', async () => {
    const answer = await ask('frontmcp/skills/load', { skillIds: ['weekly-notes'], format: 'full' });
    const text = JSON.stringify(answer);

    expect(text).toContain('noteText');
    expect(text).not.toContain('betaQuarter');
    expect(text).not.toContain('archiveFormat');
    const [skill] = answer.result?.['skills'] as Array<{ tools: Array<{ name: string; available: boolean }> }>;
    expect(skill.tools).toEqual([
      expect.objectContaining({ name: 'notes_add', available: true }),
      expect.objectContaining({ name: 'beta_report', available: false }),
      expect.objectContaining({ name: 'archive_export', available: false }),
    ]);
  });

  it('serves the widget page of a tool only while the tool is on', async () => {
    const off = await ask('resources/read', { uri: 'ui://widget/beta_report.html' });
    betaSwitch.on = true;
    const on = await ask('resources/read', { uri: 'ui://widget/beta_report.html' });

    expect(off.result?.['contents']).toBeUndefined();
    expect(on.result?.['contents']).toHaveLength(1);
  });
});
