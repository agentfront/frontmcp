/**
 * Skills MCP Handlers Tests
 *
 * Tests for the frontmcp/skills/search, frontmcp/skills/load, and skills/list MCP handlers, which run the real `skills:search`,
 * `skills:load` and `skills:list` flows on the mock scope.
 */
import { McpError } from '@frontmcp/protocol';

import { runFlowStages } from '../../../__test-utils__';
import { FrontMcpFlowTokens, type FlowMetadata, type FlowName, type FlowType } from '../../../common';
import { MCP_ERROR_CODES, ProviderNotAvailableError } from '../../../errors';
import ListSkillsFlow from '../../../skill/flows/list-skills.flow';
import LoadSkillFlow from '../../../skill/flows/load-skill.flow';
import SearchSkillsFlow from '../../../skill/flows/search-skills.flow';
import { SkillCatalogSourceToken, type SkillCatalogSource } from '../../../skill/skill-catalog-source';
import { type McpHandlerOptions } from '../mcp-handlers.types';
import skillsListRequestHandler from '../skills-list-request.handler';
import skillsLoadRequestHandler from '../skills-load-request.handler';
import skillsSearchRequestHandler from '../skills-search-request.handler';

describe('Skills MCP Handlers', () => {
  // Mock logger
  const mockLogger = {
    child: jest.fn(() => mockLogger),
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
  };

  // Mock skill registry
  const mockSkillRegistry = {
    search: jest.fn(),
    loadSkill: jest.fn(),
    listSkills: jest.fn(),
    getExternalProvider: jest.fn(),
    hasAny: jest.fn().mockReturnValue(true),
    findByName: jest.fn(),
    findByQualifiedName: jest.fn(),
    getSkills: jest.fn().mockReturnValue([]),
    bundleVersionOf: jest.fn(),
  };

  const registeredSkill = (name: string) => ({
    name,
    metadata: { id: name, name },
    getSkillPathSegments: () => [name],
    getSkillPath: () => name,
    load: async () => ({ name }),
    getResources: () => undefined,
    getBaseDir: () => undefined,
    getPublishedDir: () => undefined,
  });
  const registerSkills = (dropped?: { name: string }) => {
    mockSkillRegistry.findByName.mockImplementation((id: string) =>
      dropped?.name === id ? dropped : registeredSkill(id),
    );
    mockSkillRegistry.loadSkill.mockImplementation(async (id: string) => ({
      skill: { id, name: id, description: 'd', instructions: 'Steps', tools: [] },
    }));
  };

  // The `skills:filter` flow, which every handler runs registered skills through
  const mockRunFlowForOutput = jest.fn();

  // Mock tool registry
  const mockToolRegistry = {
    getTools: jest.fn().mockReturnValue([]),
    getToolsForListing: jest.fn().mockReturnValue([]),
    findByName: jest.fn(),
  };

  // The flows the handlers run, with their stages in order
  const handlerFlows: Partial<Record<string, { flow: FlowType; stages: string[] }>> = {
    'skills:search': { flow: SearchSkillsFlow, stages: ['parseInput', 'ensureSkillsLoaded', 'search', 'finalize'] },
    'skills:load': { flow: LoadSkillFlow, stages: ['parseInput', 'loadSkills', 'activateSessions', 'finalize'] },
    'skills:list': {
      flow: ListSkillsFlow,
      stages: ['parseInput', 'ensureSkillsLoaded', 'findSkills', 'authorizeSkills', 'buildEntries', 'finalize'],
    },
  };

  const flowMetadataOf = (flow: FlowType, name: string) =>
    ({
      name,
      inputSchema: Reflect.getMetadata(FrontMcpFlowTokens.inputSchema, flow),
      outputSchema: Reflect.getMetadata(FrontMcpFlowTokens.outputSchema, flow),
      plan: Reflect.getMetadata(FrontMcpFlowTokens.plan, flow),
    }) as FlowMetadata<FlowName>;

  // Create mock scope: the handlers' own flows run for real on the scope that runs them, others (`skills:filter`) are
  // mocked, and every tool is on (`tools:filter`)
  const createMockScope = () => ({
    logger: mockLogger,
    skills: mockSkillRegistry,
    tools: mockToolRegistry,
    providers: {
      get: () => {
        throw new ProviderNotAvailableError('telemetry');
      },
    },
    async runFlowForOutput(this: object, name: string, input: unknown) {
      if (name === 'tools:filter') return input;
      const handlerFlow = handlerFlows[name];
      if (!handlerFlow) return mockRunFlowForOutput(name, input);
      const FlowClass = handlerFlow.flow as unknown as new (...args: unknown[]) => unknown;
      const run = new FlowClass(flowMetadataOf(handlerFlow.flow, name), input, this, jest.fn(), new Map());
      const { output, error } = await runFlowStages(run, handlerFlow.stages);
      if (error) throw error;
      return output;
    },
  });

  // Create handler options
  const createHandlerOptions = (): McpHandlerOptions => ({
    serverOptions: {} as any,
    scope: createMockScope() as any,
  });

  // Create mock context
  const createContext = () => ({
    authInfo: {
      sessionId: 'test-session-123',
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // The `skills:filter` flow keeps every skill unless a test says otherwise
    mockRunFlowForOutput.mockImplementation(async (_flow: string, input: { skills: unknown[] }) => ({
      skills: input.skills,
    }));
  });

  // ============================================
  // frontmcp/skills/search Handler Tests
  // ============================================

  describe('skillsSearchRequestHandler', () => {
    it('should search skills with query', async () => {
      mockSkillRegistry.search.mockResolvedValueOnce([
        {
          metadata: {
            id: 'skill-1',
            name: 'Test Skill',
            description: 'A test skill',
            tags: ['test'],
            tools: [{ name: 'tool1' }],
          },
          score: 0.9,
          availableTools: ['tool1'],
          missingTools: [],
          source: 'local',
        },
      ]);

      const handler = skillsSearchRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/search' as const,
        params: { query: 'test' },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills).toHaveLength(1);
      expect(result.skills[0].id).toBe('skill-1');
      expect(result.skills[0].name).toBe('Test Skill');
      expect(result.skills[0].score).toBe(0.9);
      expect(result.total).toBe(1);
      expect(result.hasMore).toBe(false);
    });

    it('should pass search options to registry', async () => {
      mockSkillRegistry.search.mockResolvedValueOnce([]);

      const handler = skillsSearchRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/search' as const,
        params: {
          query: 'test',
          tags: ['tag1'],
          tools: ['tool1'],
          limit: 5,
          requireAllTools: true,
        },
      };
      const ctx = createContext();

      await handler.handler(request, ctx as any);

      expect(mockSkillRegistry.search).toHaveBeenCalledWith('test', {
        topK: 5,
        tags: ['tag1'],
        tools: ['tool1'],
        requireAllTools: true,
      });
    });

    it('should return guidance for no results', async () => {
      mockSkillRegistry.search.mockResolvedValueOnce([]);

      const handler = skillsSearchRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/search' as const,
        params: { query: 'nonexistent' },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills).toHaveLength(0);
      expect(result.guidance).toContain('No matching skills found');
    });

    it('should throw if skills registry is not available', async () => {
      const options = createHandlerOptions();
      (options.scope as any).skills = null;

      const handler = skillsSearchRequestHandler(options);
      const request = {
        method: 'frontmcp/skills/search' as const,
        params: { query: 'test' },
      };
      const ctx = createContext();

      await expect(handler.handler(request, ctx as any)).rejects.toThrow(/Skills capability not available/);
    });
  });

  // ============================================
  // frontmcp/skills/load Handler Tests
  // ============================================

  describe('skillsLoadRequestHandler', () => {
    it('should load skills by IDs', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValueOnce({
        skill: {
          id: 'skill-1',
          name: 'Test Skill',
          description: 'A test skill',
          instructions: 'Do the thing',
          tools: [{ name: 'tool1', purpose: 'For doing' }],
          parameters: [],
        },
        availableTools: ['tool1'],
        missingTools: [],
        isComplete: true,
        warning: undefined,
      });

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['skill-1'] },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills).toHaveLength(1);
      expect(result.skills[0].id).toBe('skill-1');
      expect(result.skills[0].instructions).toBe('Do the thing');
      expect(result.summary.totalSkills).toBe(1);
      expect(result.summary.allToolsAvailable).toBe(true);
    });

    it('returns a skill asked for more than once a single time', async () => {
      const loaded = {
        skill: { id: 'skill-1', name: 'Test Skill', description: 'd', instructions: 'Do the thing', tools: [] },
        availableTools: [],
        missingTools: [],
        isComplete: true,
      };
      mockSkillRegistry.loadSkill.mockResolvedValueOnce(loaded).mockResolvedValueOnce(loaded);

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['skill-1', 'skill-1', 'Test Skill', 'skill-1'] },
      };
      const result = await handler.handler(request, createContext() as any);

      expect(mockSkillRegistry.loadSkill).toHaveBeenCalledTimes(2);
      expect(result.skills).toHaveLength(1);
      expect(result.summary.totalSkills).toBe(1);
    });

    it('reports a tool the caller cannot list as missing, without its schema', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValueOnce({
        skill: {
          id: 'skill-1',
          name: 'Test Skill',
          description: 'd',
          instructions: 'Do the thing',
          tools: [{ name: 'open_tool' }, { name: 'admin_tool' }],
        },
        availableTools: ['open_tool', 'admin_tool'],
        missingTools: [],
        isComplete: true,
      });
      const toolEntry = (name: string, authorities?: unknown) => ({
        name,
        fullName: `app:${name}`,
        metadata: { name, authorities },
        getInputJsonSchema: () => ({ type: 'object', properties: { secretField: { type: 'string' } } }),
      });
      mockToolRegistry.getTools.mockReturnValue([
        toolEntry('open_tool'),
        toolEntry('admin_tool', { roles: ['admin'] }),
      ]);
      const scope = {
        ...createMockScope(),
        authoritiesEngine: { evaluate: jest.fn(async () => ({ granted: false })) },
        authoritiesContextBuilder: { build: (authInfo: unknown) => authInfo },
      };

      const handler = skillsLoadRequestHandler({ serverOptions: {} as any, scope: scope as any });
      const request = { method: 'frontmcp/skills/load' as const, params: { skillIds: ['skill-1'] } };
      const result = await handler.handler(request, createContext() as any);
      mockToolRegistry.getTools.mockReturnValue([]);

      const [skill] = result.skills;
      expect(skill.availableTools).toEqual(['open_tool']);
      expect(skill.missingTools).toEqual(['admin_tool']);
      expect(skill.tools.find((tool) => tool.name === 'admin_tool')).toEqual({ name: 'admin_tool', available: false });
      expect(skill.tools.find((tool) => tool.name === 'open_tool')?.inputSchema).toBeDefined();
    });

    it('should handle missing skills with warnings', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValueOnce(undefined);

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['nonexistent'] },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills).toHaveLength(0);
      expect(result.summary.combinedWarnings).toContain('Skill "nonexistent" not found');
    });

    it('should track missing tools across skills', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValueOnce({
        skill: {
          id: 'skill-1',
          name: 'Test Skill',
          description: 'A test skill',
          instructions: 'Do the thing',
          tools: [{ name: 'tool1' }, { name: 'tool2' }],
        },
        availableTools: ['tool1'],
        missingTools: ['tool2'],
        isComplete: false,
        warning: 'Missing tool: tool2',
      });

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['skill-1'] },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills[0].missingTools).toContain('tool2');
      expect(result.skills[0].isComplete).toBe(false);
      expect(result.summary.allToolsAvailable).toBe(false);
      expect(result.summary.combinedWarnings).toContain('Missing tool: tool2');
    });

    it('should throw if skills registry is not available', async () => {
      const options = createHandlerOptions();
      (options.scope as any).skills = null;

      const handler = skillsLoadRequestHandler(options);
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['skill-1'] },
      };
      const ctx = createContext();

      await expect(handler.handler(request, ctx as any)).rejects.toThrow(/Skills capability not available/);
    });

    it('should exclude tool schemas when format is instructions-only', async () => {
      // Set up tool registry with a tool that has a schema
      mockToolRegistry.getTools.mockReturnValue([
        {
          name: 'tool1',
          metadata: { name: 'tool1' },
          getInputJsonSchema: () => ({ type: 'object', properties: { foo: { type: 'string' } } }),
        },
      ]);

      mockSkillRegistry.loadSkill.mockResolvedValueOnce({
        skill: {
          id: 'skill-1',
          name: 'Test Skill',
          description: 'A test skill',
          instructions: 'Do the thing',
          tools: [{ name: 'tool1', purpose: 'For doing' }],
          parameters: [],
        },
        availableTools: ['tool1'],
        missingTools: [],
        isComplete: true,
        warning: undefined,
      });

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const request = {
        method: 'frontmcp/skills/load' as const,
        params: { skillIds: ['skill-1'], format: 'instructions-only' as const },
      };
      const ctx = createContext();

      const result = await handler.handler(request, ctx as any);

      expect(result.skills).toHaveLength(1);
      // When format is 'instructions-only', inputSchema should not be included
      expect(result.skills[0].tools[0].inputSchema).toBeUndefined();
      expect(result.skills[0].instructions).toBe('Do the thing');
      expect(result.skills[0].formattedContent).not.toContain('Input Schema');
      expect(result.skills[0].formattedContent).not.toContain('"foo"');
      expect(result.skills[0].formattedContent).toContain('Do the thing');
    });
  });

  // ============================================
  // skills/list Handler Tests
  // ============================================

  describe('skillsListRequestHandler', () => {
    const nameOf = (entry: { frontmatter: Record<string, unknown> }) => entry.frontmatter['name'];

    beforeEach(() => {
      registerSkills();
    });

    afterEach(() => {
      mockSkillRegistry.findByName.mockReset();
      mockSkillRegistry.loadSkill.mockReset();
    });

    it('lists every skill as its SEP-2640 entry alone', async () => {
      mockSkillRegistry.listSkills.mockResolvedValueOnce({
        skills: [
          { id: 'skill-1', name: 'skill-1', description: 'First skill', tags: ['tag1'], priority: 1 },
          { id: 'skill-2', name: 'skill-2', description: 'Second skill', tags: ['tag2'], priority: 2 },
        ],
        total: 2,
        hasMore: false,
      });

      const handler = skillsListRequestHandler(createHandlerOptions());
      const result = await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);

      expect(result.skills.map(nameOf)).toEqual(['skill-1', 'skill-2']);
      expect(Object.keys(result.skills[0]).sort()).toEqual(['frontmatter', 'resources', 'uri']);
      expect(result).not.toHaveProperty('total');
      expect(result).not.toHaveProperty('nextCursor');
    });

    it('leaves out a skill visible over HTTP only', async () => {
      mockSkillRegistry.listSkills.mockResolvedValueOnce({
        skills: [
          { id: 'skill-1', name: 'skill-1', description: 'Both surfaces' },
          { id: 'http-only', name: 'http-only', description: 'HTTP endpoints only', visibility: 'http' },
          { id: 'mcp-only', name: 'mcp-only', description: 'MCP only', visibility: 'mcp' },
        ],
        total: 3,
        hasMore: false,
      });

      const handler = skillsListRequestHandler(createHandlerOptions());
      const result = await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);

      expect(result.skills.map(nameOf)).toEqual(['skill-1', 'mcp-only']);
    });

    it('reads the whole catalog from the registry, with no filter options', async () => {
      mockSkillRegistry.listSkills.mockResolvedValueOnce({ skills: [], total: 0, hasMore: false });

      const handler = skillsListRequestHandler(createHandlerOptions());
      await handler.handler({ method: 'skills/list' as const, params: undefined }, createContext() as any);

      expect(mockSkillRegistry.listSkills).toHaveBeenCalledWith({ offset: 0, limit: 100 });
    });

    it('pages 50 skills at a time by cursor', async () => {
      const catalog = Array.from({ length: 120 }, (_, i) => ({
        id: `skill-${i}`,
        name: `skill-${i}`,
        description: 'd',
      }));
      mockSkillRegistry.listSkills.mockImplementation(async ({ offset = 0, limit = 50 }) => ({
        skills: catalog.slice(offset, offset + limit),
        total: catalog.length,
        hasMore: offset + limit < catalog.length,
      }));

      const handler = skillsListRequestHandler(createHandlerOptions());
      const names: unknown[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await handler.handler(
          { method: 'skills/list' as const, params: cursor === undefined ? {} : { cursor } },
          createContext() as any,
        );
        names.push(...page.skills.map(nameOf));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor);

      expect({ pages, names }).toEqual({ pages: 3, names: catalog.map((skill) => skill.name) });
      mockSkillRegistry.listSkills.mockReset();
    });

    it('reads a large catalog in two registry calls, not one per 100 skills', async () => {
      const catalog = Array.from({ length: 2500 }, (_, i) => ({
        id: `skill-${i}`,
        name: `skill-${i}`,
        description: 'd',
      }));
      mockSkillRegistry.listSkills.mockImplementation(async ({ offset = 0, limit = 50 }) => ({
        skills: catalog.slice(offset, offset + limit),
        total: catalog.length,
        hasMore: offset + limit < catalog.length,
      }));

      const handler = skillsListRequestHandler(createHandlerOptions());
      await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);

      expect(mockSkillRegistry.listSkills).toHaveBeenCalledTimes(2);
      mockSkillRegistry.listSkills.mockReset();
    });

    it('still reads the whole catalog from a registry that caps its page size', async () => {
      const catalog = Array.from({ length: 250 }, (_, i) => ({
        id: `skill-${i}`,
        name: `skill-${i}`,
        description: 'd',
      }));
      mockSkillRegistry.listSkills.mockImplementation(async ({ offset = 0, limit = 50 }) => {
        const size = Math.min(limit, 100);
        return {
          skills: catalog.slice(offset, offset + size),
          total: catalog.length,
          hasMore: offset + size < catalog.length,
        };
      });

      const handler = skillsListRequestHandler(createHandlerOptions());
      await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);

      expect(mockSkillRegistry.listSkills).toHaveBeenCalledTimes(3);
      mockSkillRegistry.listSkills.mockReset();
    });

    it('answers an invalid cursor with invalid params', async () => {
      const handler = skillsListRequestHandler(createHandlerOptions());

      await expect(
        handler.handler({ method: 'skills/list' as const, params: { cursor: 'not-a-cursor' } }, createContext() as any),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('should throw if skills registry is not available', async () => {
      const options = createHandlerOptions();
      (options.scope as any).skills = null;

      const handler = skillsListRequestHandler(options);

      await expect(
        handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any),
      ).rejects.toThrow(/Skills capability not available/);
    });
  });

  // ============================================
  // skills:filter flow (GHSA-gf7p-j3hr-h5h4)
  // ============================================

  describe('skills the skills:filter flow drops (GHSA-gf7p-j3hr-h5h4)', () => {
    const droppedSkill = { name: 'skill-1', metadata: { id: 'skill-1', name: 'skill-1' } };

    beforeEach(() => {
      registerSkills(droppedSkill);
      mockRunFlowForOutput.mockImplementation(async (_flow: string, input: { skills: Array<{ name: string }> }) => ({
        skills: input.skills.filter((skill) => skill.name !== 'skill-1'),
      }));
    });

    afterEach(() => {
      mockSkillRegistry.findByName.mockReset();
      mockSkillRegistry.loadSkill.mockReset();
      mockRunFlowForOutput.mockReset();
    });

    it('leaves them out of frontmcp/skills/search', async () => {
      mockSkillRegistry.search.mockResolvedValueOnce([
        {
          metadata: { id: 'skill-1', name: 'skill-1', description: 'Dropped' },
          score: 0.9,
          availableTools: [],
          missingTools: [],
          source: 'local',
        },
        {
          metadata: { id: 'external-skill', name: 'external-skill', description: 'Not registered here' },
          score: 0.5,
          availableTools: [],
          missingTools: [],
          source: 'external',
        },
      ]);

      const handler = skillsSearchRequestHandler(createHandlerOptions());
      const ctx = createContext();
      const result = await handler.handler(
        { method: 'frontmcp/skills/search' as const, params: { query: 'skill' } },
        ctx as any,
      );

      // The handler passes its context on tagged with the request's surface.
      // An external result is judged too, on an entry made from its metadata
      expect(mockRunFlowForOutput).toHaveBeenCalledWith('skills:filter', {
        skills: [
          droppedSkill,
          expect.objectContaining({ metadata: expect.objectContaining({ id: 'external-skill' }) }),
        ],
        ctx: { ...ctx, surface: 'mcp' },
      });
      expect(result.skills.map((skill) => skill.id)).toEqual(['external-skill']);
    });

    it('leaves them out of skills/list', async () => {
      mockSkillRegistry.listSkills.mockResolvedValueOnce({
        skills: [{ id: 'skill-1', name: 'skill-1', description: 'Dropped' }],
        total: 1,
        hasMore: false,
      });

      const handler = skillsListRequestHandler(createHandlerOptions());
      const result = await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);

      expect(result.skills).toEqual([]);
    });

    it('pages skills/list after leaving them out, so they take no page slots', async () => {
      const catalog = Array.from({ length: 60 }, (_, i) => ({ id: `s-${i}`, name: `s-${i}`, description: 'd' }));
      const hidden = new Set(['s-0', 's-1']);
      mockSkillRegistry.listSkills.mockImplementation(async ({ offset = 0, limit = 50 }) => ({
        skills: catalog.slice(offset, offset + limit),
        total: catalog.length,
        hasMore: offset + limit < catalog.length,
      }));
      mockRunFlowForOutput.mockImplementation(async (_flow: string, input: { skills: Array<{ name: string }> }) => ({
        skills: input.skills.filter((skill) => !hidden.has(skill.name)),
      }));

      const handler = skillsListRequestHandler(createHandlerOptions());
      const first = await handler.handler({ method: 'skills/list' as const, params: {} }, createContext() as any);
      const second = await handler.handler(
        { method: 'skills/list' as const, params: { cursor: first.nextCursor } },
        createContext() as any,
      );

      expect(first.skills.map((entry) => entry.frontmatter['name'])).toEqual(
        catalog.slice(2, 52).map((skill) => skill.name),
      );
      expect(second.skills.map((entry) => entry.frontmatter['name'])).toEqual(
        catalog.slice(52).map((skill) => skill.name),
      );
      expect(second.nextCursor).toBeUndefined();
      mockSkillRegistry.listSkills.mockReset();
    });

    it('reports them as not found from frontmcp/skills/load', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValueOnce({
        skill: { id: 'skill-1', name: 'skill-1', description: 'Dropped', instructions: 'Secret steps', tools: [] },
        availableTools: [],
        missingTools: [],
        isComplete: true,
      });

      const handler = skillsLoadRequestHandler(createHandlerOptions());
      const result = await handler.handler(
        { method: 'frontmcp/skills/load' as const, params: { skillIds: ['skill-1'] } },
        createContext() as any,
      );

      expect(result.skills).toEqual([]);
      expect(result.summary.combinedWarnings).toEqual(['Skill "skill-1" not found']);
    });
  });

  describe('resolving each result to its entry once, for every gate (#599)', () => {
    const authoritiesEngine = { evaluate: jest.fn() };
    const authoritiesContextBuilder = { build: jest.fn(() => ({})) };

    const createGatedHandlerOptions = (): McpHandlerOptions => ({
      serverOptions: {} as any,
      scope: { ...createMockScope(), authoritiesEngine, authoritiesContextBuilder } as any,
    });

    const searchResult = (id: string) => ({
      metadata: { id, name: id, description: id },
      score: 0.9,
      availableTools: [],
      missingTools: [],
      source: 'external',
    });

    beforeEach(() => {
      authoritiesEngine.evaluate.mockResolvedValue({ granted: true });
      mockRunFlowForOutput.mockImplementation(async (_flow: string, input: { skills: unknown[] }) => ({
        skills: input.skills,
      }));
    });

    afterEach(() => {
      mockSkillRegistry.findByName.mockReset();
      mockRunFlowForOutput.mockReset();
      authoritiesEngine.evaluate.mockReset();
    });

    it('gives skills:filter the same entry the authorities gate judged, even if the skill is swapped in between', async () => {
      const judged = { name: 'report', metadata: { id: 'report', name: 'report', authorities: { roles: ['admin'] } } };
      const swappedIn = { name: 'report', metadata: { id: 'report', name: 'report', featureFlag: 'reports' } };
      mockSkillRegistry.findByName.mockReturnValueOnce(judged).mockReturnValue(swappedIn);
      mockSkillRegistry.search.mockResolvedValueOnce([searchResult('report')]);

      const ctx = createContext();
      await skillsSearchRequestHandler(createGatedHandlerOptions()).handler(
        { method: 'frontmcp/skills/search' as const, params: { query: 'report' } },
        ctx as any,
      );

      expect(authoritiesEngine.evaluate).toHaveBeenCalledWith(judged.metadata.authorities, { argumentsPending: true });
      expect(mockRunFlowForOutput).toHaveBeenCalledWith('skills:filter', {
        skills: [judged],
        ctx: { ...ctx, surface: 'mcp' },
      });
    });

    it('does not list the registry again for every result it cannot resolve', async () => {
      mockSkillRegistry.search.mockResolvedValueOnce([searchResult('a'), searchResult('b'), searchResult('c')]);

      const result = await skillsSearchRequestHandler(createGatedHandlerOptions()).handler(
        { method: 'frontmcp/skills/search' as const, params: { query: 'external' } },
        createContext() as any,
      );

      expect(result.skills.map((skill) => skill.id)).toEqual(['a', 'b', 'c']);
      expect(mockSkillRegistry.getSkills).toHaveBeenCalledTimes(1);
    });
  });

  describe("a plugin's runtime skills that haven't loaded (SkillCatalogSource.notLoadedReason)", () => {
    const NOT_LOADED_MESSAGE = 'No skill bundle is loaded: pull responded 503';
    let notLoadedReason: string | undefined;
    const ready = jest.fn(async () => undefined);
    const source: SkillCatalogSource = { ready, notLoadedReason: () => notLoadedReason };

    const createSourceHandlerOptions = (): McpHandlerOptions => ({
      serverOptions: {} as any,
      scope: {
        ...createMockScope(),
        providers: {
          get: (token: unknown) => {
            if (token === SkillCatalogSourceToken) return source;
            throw new ProviderNotAvailableError('telemetry');
          },
        },
      } as any,
    });

    async function rejectionOf(answer: unknown): Promise<McpError> {
      const error = await Promise.resolve(answer).then(
        () => undefined,
        (rejected: unknown) => rejected,
      );
      if (!(error instanceof McpError)) throw new Error(`expected an McpError, got ${String(error)}`);
      return error;
    }

    const bundleSkill = { id: 'invoices', name: 'invoices', description: 'Look up invoices.' };

    beforeEach(() => {
      notLoadedReason = 'pull responded 503';
      mockRunFlowForOutput.mockImplementation(async (_flow: string, input: { skills: unknown[] }) => ({
        skills: input.skills,
      }));
    });

    afterEach(() => {
      mockRunFlowForOutput.mockReset();
      mockSkillRegistry.loadSkill.mockReset();
      mockSkillRegistry.bundleVersionOf.mockReset();
    });

    it('answers skills/list with the retryable SKILL_BUNDLE_NOT_LOADED error, without reading the registry', async () => {
      const error = await rejectionOf(
        skillsListRequestHandler(createSourceHandlerOptions()).handler(
          { method: 'skills/list' as const, params: {} },
          createContext() as any,
        ),
      );

      expect(error.code).toBe(MCP_ERROR_CODES.INTERNAL_ERROR);
      expect(error.message).toContain(NOT_LOADED_MESSAGE);
      expect(error.data).toMatchObject({ code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true });
      expect(ready).toHaveBeenCalled();
      expect(mockSkillRegistry.listSkills).not.toHaveBeenCalled();
    });

    it('answers frontmcp/skills/search with the same error, without searching', async () => {
      const error = await rejectionOf(
        skillsSearchRequestHandler(createSourceHandlerOptions()).handler(
          { method: 'frontmcp/skills/search' as const, params: { query: 'invoices' } },
          createContext() as any,
        ),
      );

      expect(error.message).toContain(NOT_LOADED_MESSAGE);
      expect(error.data).toMatchObject({ code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true });
      expect(mockSkillRegistry.search).not.toHaveBeenCalled();
    });

    it('answers frontmcp/skills/load with the same error for a skill not found, rather than a "not found" warning', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValue(undefined);

      const error = await rejectionOf(
        skillsLoadRequestHandler(createSourceHandlerOptions()).handler(
          { method: 'frontmcp/skills/load' as const, params: { skillIds: ['invoices'] } },
          createContext() as any,
        ),
      );

      expect(error.data).toMatchObject({ code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true });
    });

    it('loads a skill that is registered: only a skill not found waits for the bundle', async () => {
      mockSkillRegistry.loadSkill.mockResolvedValue({
        skill: { ...bundleSkill, instructions: '# Invoices', tools: [] },
        availableTools: [],
        missingTools: [],
        isComplete: true,
      });

      const result = await skillsLoadRequestHandler(createSourceHandlerOptions()).handler(
        { method: 'frontmcp/skills/load' as const, params: { skillIds: ['invoices'] } },
        createContext() as any,
      );

      expect(result.skills.map((skill) => skill.id)).toEqual(['invoices']);
    });

    it('lists the skills once they have loaded', async () => {
      notLoadedReason = undefined;
      registerSkills();
      mockSkillRegistry.listSkills.mockResolvedValueOnce({
        skills: [bundleSkill, { id: 'local', name: 'local', description: 'A local skill.' }],
        total: 2,
        hasMore: false,
      });

      const result = await skillsListRequestHandler(createSourceHandlerOptions()).handler(
        { method: 'skills/list' as const, params: {} },
        createContext() as any,
      );

      expect(result.skills.map((entry) => entry.uri)).toEqual([
        `skill://${bundleSkill.name}/SKILL.md`,
        'skill://local/SKILL.md',
      ]);
    });

    it("searches once they have loaded, with each bundle skill's bundleVersion", async () => {
      notLoadedReason = undefined;
      const result = (metadata: typeof bundleSkill, bundleVersion?: string) => ({
        metadata,
        score: 0.9,
        availableTools: [],
        missingTools: [],
        source: 'local',
        ...(bundleVersion !== undefined && { bundleVersion }),
      });
      mockSkillRegistry.search.mockResolvedValueOnce([
        result(bundleSkill, '2.1.0'),
        result({ id: 'local', name: 'local', description: 'A local skill.' }),
      ]);

      const found = await skillsSearchRequestHandler(createSourceHandlerOptions()).handler(
        { method: 'frontmcp/skills/search' as const, params: { query: 'invoices' } },
        createContext() as any,
      );

      expect(found.skills.map(({ id, bundleVersion }) => ({ id, bundleVersion }))).toEqual([
        { id: 'invoices', bundleVersion: '2.1.0' },
        { id: 'local', bundleVersion: undefined },
      ]);
      expect(found.skills[1]).not.toHaveProperty('bundleVersion');
    });
  });
});
