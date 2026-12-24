import { disposeAllCaches, invalidateScopeCache, MemorySkillHttpCache } from '../../cache';
import LlmFullTxtFlow from '../http/llm-full-txt.flow';
import LlmTxtFlow from '../http/llm-txt.flow';

type SkillStub = {
  name: string;
  fullName: string;
  metadata: { name: string; description: string };
  tools: string[];
  getDescription(): string;
  getToolNames(): string[];
};

const skillNamed = (name: string, text = `${name} description`, tools: string[] = []): SkillStub => ({
  name,
  fullName: `app:${name}`,
  metadata: { name, description: text },
  tools,
  getDescription: () => text,
  getToolNames: () => tools,
});

type ToolStub = { name: string; metadata: { enabled?: boolean }; getInputJsonSchema(): object };

const toolNamed = (name: string, argument: string, enabled?: boolean): ToolStub => ({
  name,
  metadata: { enabled },
  getInputJsonSchema: () => ({ type: 'object', properties: { [argument]: { type: 'string' } } }),
});

/** A scope whose registry holds `catalog.skills`, with the skills HTTP cache on. */
function scopeWith(catalog: { skills: SkillStub[]; tools?: ToolStub[] }, scopeId: string) {
  return {
    metadata: { id: scopeId, skillsConfig: { enabled: true, cache: { enabled: true } } },
    logger: { warn: jest.fn(), verbose: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() },
    skills: {
      hasAny: () => catalog.skills.length > 0,
      getSkills: () => catalog.skills,
      loadSkill: async (name: string) => {
        const skill = catalog.skills.find((one) => one.name === name) as SkillStub;
        const tools = skill.tools.map((tool) => ({ name: tool }));
        return {
          skill: { id: name, name, description: '', instructions: skill.metadata.description, tools },
          availableTools: skill.tools,
          missingTools: [],
          isComplete: true,
        };
      },
    },
    tools: { getTools: () => catalog.tools ?? [] },
    onDispose: jest.fn(),
    // `skills:filter` leaves out nothing, and `tools:filter` the tools that are switched off
    runFlowForOutput: async (_flow: string, { skills, tools }: { skills?: SkillStub[]; tools?: ToolStub[] }) => ({
      skills,
      tools: tools?.filter((tool) => tool.metadata.enabled !== false),
    }),
  };
}

/** Run one stage of a flow on a stub, and return the body it responded with. */
async function bodyOf(flow: { prototype: { generateContent(): Promise<void> } }, scope: unknown): Promise<string> {
  const respond = jest.fn();
  await flow.prototype.generateContent.call({
    scope,
    state: { required: { authInfo: {} } },
    respond,
    tryGetContext: () => undefined,
  });
  return respond.mock.calls[0][0].body;
}

describe('the cached /llm.txt and /llm_full.txt documents', () => {
  afterEach(() => disposeAllCaches());

  it.each([
    ['/llm_full.txt', LlmFullTxtFlow, 'scope-full'],
    ['/llm.txt', LlmTxtFlow, 'scope-compact'],
  ])('%s is made again once a skill is removed, not served from the earlier catalog', async (_path, flow, scopeId) => {
    const catalog = { skills: [skillNamed('public-skill'), skillNamed('removed-skill')] };
    const scope = scopeWith(catalog, scopeId);

    expect(await bodyOf(flow, scope)).toContain('removed-skill');

    catalog.skills = [skillNamed('public-skill')];
    const body = await bodyOf(flow, scope);

    expect(body).toContain('public-skill');
    expect(body).not.toContain('removed-skill');
  });

  it.each([
    ['/llm_full.txt', LlmFullTxtFlow],
    ['/llm.txt', LlmTxtFlow],
  ])('%s is made again once the text of a skill changes', async (_path, flow) => {
    const catalog = { skills: [skillNamed('guide', 'the first text')] };
    const scope = scopeWith(catalog, 'scope-text');

    expect(await bodyOf(flow, scope)).toContain('the first text');

    catalog.skills = [skillNamed('guide', 'the second text')];

    expect(await bodyOf(flow, scope)).toContain('the second text');
  });

  it('/llm_full.txt is made again once a tool is switched off or takes another input', async () => {
    const catalog = { skills: [skillNamed('guide', 'text', ['report'])], tools: [toolNamed('report', 'month')] };
    const scope = scopeWith(catalog, 'scope-tool');

    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('month');

    catalog.tools = [toolNamed('report', 'quarter')];
    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('quarter');

    catalog.tools = [toolNamed('report', 'quarter', false)];
    const body = await bodyOf(LlmFullTxtFlow, scope);
    expect(body).toContain('Missing: report');
    expect(body).not.toContain('quarter');
  });

  it('/llm_full.txt is made again once the tool it prints takes another input, of two that share a name', async () => {
    const other = toolNamed('report', 'week');
    const catalog = { skills: [skillNamed('guide', 'text', ['report'])], tools: [toolNamed('report', 'month'), other] };
    const scope = scopeWith(catalog, 'scope-shared-name');

    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('month');

    catalog.tools = [toolNamed('report', 'quarter'), other];
    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('quarter');
  });

  it('/llm_full.txt is not kept when a tool is replaced while it is made', async () => {
    const catalog = { skills: [skillNamed('guide', 'text', ['report'])], tools: [toolNamed('report', 'month')] };
    const store = jest.spyOn(MemorySkillHttpCache.prototype, 'setLlmFullTxt');
    const read = jest.spyOn(MemorySkillHttpCache.prototype, 'getLlmFullTxt').mockImplementationOnce(async () => {
      catalog.tools = [toolNamed('report', 'quarter')];
      return null;
    });
    const scope = scopeWith(catalog, 'scope-replaced');

    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('quarter');
    expect(store).not.toHaveBeenCalled();

    expect(await bodyOf(LlmFullTxtFlow, scope)).toContain('quarter');
    expect(store).toHaveBeenCalledTimes(1);
    store.mockRestore();
    read.mockRestore();
  });

  it.each([
    ['/llm_full.txt', LlmFullTxtFlow, 'setLlmFullTxt'],
    ['/llm.txt', LlmTxtFlow, 'setLlmTxt'],
  ] as const)('%s is made once while the catalog is unchanged, and again once it is invalidated', async (...test) => {
    const [, flow, stored] = test;
    const store = jest.spyOn(MemorySkillHttpCache.prototype, stored);
    const scope = scopeWith({ skills: [skillNamed('guide')] }, 'scope-unchanged');

    const first = await bodyOf(flow, scope);
    expect(await bodyOf(flow, scope)).toBe(first);
    expect(store).toHaveBeenCalledTimes(1);

    await invalidateScopeCache('scope-unchanged');
    expect(await bodyOf(flow, scope)).toBe(first);
    expect(store).toHaveBeenCalledTimes(2);
    store.mockRestore();
  });
});
