// file: libs/plugins/src/codecall/__tests__/search-skills.tool.spec.ts

import type { z } from '@frontmcp/lazy-zod';

import type { searchSkillsToolInputSchema, SearchSkillsToolOutput } from '../tools/search-skills.schema';
import SearchSkillsTool from '../tools/search-skills.tool';

// Mock the SDK — mirrors the pattern in search.tool.spec.ts.
jest.mock('@frontmcp/sdk', () => ({
  isListedByAuthorities: jest.requireActual('@frontmcp/sdk').isListedByAuthorities,
  skillsServedTo: jest.requireActual('@frontmcp/sdk').skillsServedTo,
  // Every skill is servable here; the real `skills:filter` flow is covered by codecall-skill-filter.flow.spec.ts.
  filterServableSkills: async (_scope: unknown, skills: unknown[]) => skills,
  // Names are found, and tools for the app page only told apart, as the SDK does it
  lookupTool: jest.requireActual('@frontmcp/sdk').lookupTool,
  isAppOnlyTool: jest.requireActual('@frontmcp/sdk').isAppOnlyTool,
  // CodeCall's error classes extend these
  PublicMcpError: jest.requireActual('@frontmcp/sdk').PublicMcpError,
  ToolNotFoundError: jest.requireActual('@frontmcp/sdk').ToolNotFoundError,
  Tool: () => (target: unknown) => target,
  ToolContext: class MockToolContext {
    private services = new Map<unknown, unknown>();
    public scope: Record<string, unknown> = {};

    constructor(_args?: unknown) {
      // intentionally empty
    }

    get(token: unknown): unknown {
      return this.services.get(token);
    }

    setService(token: unknown, service: unknown) {
      this.services.set(token, service);
    }
  },
}));

interface MockSkillEntry {
  name: string;
  metadata: object;
  isExecutable: () => boolean;
  isKnowledgeOnly: () => boolean;
}

interface MockSearchResult {
  metadata: {
    name: string;
    description: string;
    tags?: string[];
    tools?: Array<string | { name: string }>;
    referencedOperations?: Array<{ spec: string; operationId: string }>;
  };
  score: number;
  availableTools: string[];
  missingTools: string[];
  source: 'local' | 'external';
}

function entry(name: string, executable: boolean): MockSkillEntry {
  return {
    name,
    metadata: {},
    isExecutable: () => executable,
    isKnowledgeOnly: () => !executable,
  };
}

function describeExecutable(): MockSearchResult['metadata'] {
  return {
    name: 'refund',
    description: 'Issue a refund',
    tags: ['billing'],
    referencedOperations: [
      { spec: 'acme', operationId: 'getOrder' },
      { spec: 'acme', operationId: 'issueRefund' },
    ],
  };
}

type SearchSkillsCallInput = z.input<z.ZodObject<typeof searchSkillsToolInputSchema>>;

describe('SearchSkillsTool', () => {
  let tool: Omit<SearchSkillsTool, 'scope' | 'execute'> & {
    setService: (token: unknown, service: unknown) => void;
    scope: { skills: { getExecutableSkills: jest.Mock; search: jest.Mock } };
    execute(input: SearchSkillsCallInput): Promise<SearchSkillsToolOutput>;
  };
  let mockRegistry: { getExecutableSkills: jest.Mock; search: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();

    mockRegistry = {
      getExecutableSkills: jest.fn(),
      search: jest.fn(),
    };

    // Mirror search-knowledge.tool.spec.ts: the mocked ToolContext takes
    // no required args, so we can cast to a parameterless constructor and
    // avoid `any`. `scope` is injected matching the typed local.
    type SearchSkillsToolCtor = new () => typeof tool;
    tool = new (SearchSkillsTool as unknown as SearchSkillsToolCtor)();
    tool.scope = { skills: mockRegistry };
  });

  describe('authorities', () => {
    it("leaves out a skill its authorities withhold, judging the caller's extra.user as its user", async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([
        { ...entry('refund', true), metadata: { authorities: { role: 'billing' } } },
        { ...entry('audit', true), metadata: { authorities: { role: 'auditor' } } },
      ]);
      mockRegistry.search.mockResolvedValueOnce([
        { metadata: describeExecutable(), score: 0.85, availableTools: [], missingTools: [], source: 'local' as const },
      ]);
      Object.assign(tool, { authInfo: { extra: { user: { roles: ['auditor'] } } } });
      Object.assign(tool.scope, {
        authoritiesEngine: {
          evaluate: async (authorities: { role: string }, context: { user?: { roles?: string[] } }) => ({
            granted: context.user?.roles?.includes(authorities.role) === true,
          }),
        },
        authoritiesContextBuilder: { build: (authInfo: unknown) => authInfo },
      });

      const result = await tool.execute({ queries: ['refund an order'], topK: 5, minRelevanceScore: 0.1 });

      expect(result.skills).toEqual([]);
      expect(result.totalExecutableSkills).toBe(1);
    });

    it("leaves out a skill of an app the caller's token does not name", async () => {
      const skill = { ...entry('refund', true), owner: { kind: 'app', id: 'billing', ref: Symbol('billing') } };
      Object.assign(mockRegistry, { getSkills: () => [skill] });
      Object.assign(tool.scope, { apps: { getApps: () => [{ id: 'billing', metadata: {} }] } });
      mockRegistry.getExecutableSkills.mockReturnValue([skill]);
      mockRegistry.search.mockResolvedValue([
        { metadata: describeExecutable(), score: 0.85, availableTools: [], missingTools: [], source: 'local' as const },
      ]);
      const totalFor = async (apps: string[]) => {
        Object.assign(tool, { authInfo: { user: { sub: 'ada', authorized_apps: apps } } });
        return (await tool.execute({ queries: ['refund an order'] })).totalExecutableSkills;
      };

      expect(await totalFor(['billing'])).toBe(1);
      expect(await totalFor(['desk'])).toBe(0);
    });
  });

  describe('happy path', () => {
    it('returns ranked executable skills with inlined operations', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true), entry('audit', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        {
          metadata: describeExecutable(),
          score: 0.85,
          availableTools: [],
          missingTools: [],
          source: 'local' as const,
        },
      ]);

      const result: SearchSkillsToolOutput = await tool.execute({
        queries: ['refund an order'],
        topK: 5,
        minRelevanceScore: 0.1,
      });

      expect(result.skills).toHaveLength(1);
      expect(result.skills[0]).toMatchObject({
        name: 'refund',
        description: 'Issue a refund',
        tags: ['billing'],
        operations: [
          { spec: 'acme', operationId: 'getOrder' },
          { spec: 'acme', operationId: 'issueRefund' },
        ],
        relevanceScore: 0.85,
        matchedQueries: ['refund an order'],
        source: 'local',
      });
      expect(result.totalExecutableSkills).toBe(2);
    });

    it('deduplicates skills matched by multiple queries; highest score wins', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]);
      mockRegistry.search
        .mockResolvedValueOnce([
          { metadata: describeExecutable(), score: 0.7, availableTools: [], missingTools: [], source: 'local' },
        ])
        .mockResolvedValueOnce([
          { metadata: describeExecutable(), score: 0.9, availableTools: [], missingTools: [], source: 'local' },
        ]);

      const result = await tool.execute({ queries: ['refund', 'cancel'] });

      expect(result.skills).toHaveLength(1);
      expect(result.skills[0].relevanceScore).toBe(0.9);
      expect(result.skills[0].matchedQueries).toEqual(['refund', 'cancel']);
    });

    it('filters out knowledge-only skills returned by the registry search', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        {
          metadata: { name: 'refund-policy', description: 'Policy', tags: [] },
          score: 0.95,
          availableTools: [],
          missingTools: [],
          source: 'local',
        },
        {
          metadata: describeExecutable(),
          score: 0.6,
          availableTools: [],
          missingTools: [],
          source: 'local',
        },
      ]);

      const result = await tool.execute({ queries: ['refund'] });

      expect(result.skills).toHaveLength(1);
      expect(result.skills[0].name).toBe('refund');
    });

    it('captures decorator-declared tools from the result metadata', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('with-tools', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        {
          metadata: {
            name: 'with-tools',
            description: 'Has tool refs',
            tags: [],
            tools: ['some_tool', { name: 'another_tool' }],
          },
          score: 0.8,
          availableTools: ['some_tool'],
          missingTools: ['another_tool'],
          source: 'local',
        },
      ]);

      const result = await tool.execute({ queries: ['anything'] });
      expect(result.skills[0].tools).toEqual(['some_tool', 'another_tool']);
      expect(result.skills[0].operations).toEqual([]);
    });
  });

  describe('warnings', () => {
    it('warns when no executable skills match', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([]);
      mockRegistry.search.mockResolvedValueOnce([]);

      const result = await tool.execute({ queries: ['nothing'] });
      expect(result.skills).toEqual([]);
      expect(result.warnings.some((w) => w.type === 'no_results')).toBe(true);
    });

    it('warns when excludeSkillNames contains a name that does not exist', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        { metadata: describeExecutable(), score: 0.8, availableTools: [], missingTools: [], source: 'local' },
      ]);

      const result = await tool.execute({ queries: ['refund'], excludeSkillNames: ['unknown-skill'] });

      const warn = result.warnings.find((w) => w.type === 'excluded_skill_not_found');
      expect(warn).toBeDefined();
      expect(warn?.affectedSkills).toEqual(['unknown-skill']);
    });

    it('warns when results were filtered out by minRelevanceScore', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true), entry('other', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        { metadata: describeExecutable(), score: 0.8, availableTools: [], missingTools: [], source: 'local' },
        {
          metadata: { ...describeExecutable(), name: 'other' },
          score: 0.05,
          availableTools: [],
          missingTools: [],
          source: 'local',
        },
      ]);

      const result = await tool.execute({ queries: ['refund'], minRelevanceScore: 0.1 });
      expect(result.skills.map((s) => s.name)).toEqual(['refund']);
      expect(result.warnings.some((w) => w.type === 'low_relevance')).toBe(true);
    });

    it('honours the excludeSkillNames filter for known skills', async () => {
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]);
      mockRegistry.search.mockResolvedValueOnce([
        { metadata: describeExecutable(), score: 0.9, availableTools: [], missingTools: [], source: 'local' },
      ]);

      const result = await tool.execute({ queries: ['refund'], excludeSkillNames: ['refund'] });
      expect(result.skills).toEqual([]);
    });
  });

  describe('parallelism', () => {
    it('dispatches every query concurrently (Promise.all, not sequential await)', async () => {
      // Regression: this previously awaited each query in a for-loop, multiplying
      // search latency by `queries.length`. If the impl regresses to serial
      // awaits, the elapsed time would exceed the sum-of-individual-delays;
      // here we instead verify that all calls have been issued BEFORE any of
      // their responses are resolved.
      const inflight: Array<() => void> = [];
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]);
      mockRegistry.search.mockImplementation(
        () =>
          new Promise((resolve) => {
            inflight.push(() => resolve([]));
          }),
      );

      const promise = tool.execute({ queries: ['a', 'b', 'c'] });

      // Yield a few microtask turns so the synchronous Promise.all kicks off.
      for (let i = 0; i < 5; i++) await Promise.resolve();

      // All three search() calls must have been issued already; this only
      // holds if the impl ran them in parallel.
      expect(inflight).toHaveLength(3);

      // Resolve them and let execute() finish.
      inflight.forEach((resolve) => resolve());
      await promise;
    });
  });

  describe('hidden executable skills', () => {
    it('hidden skills are silently excluded — getExecutableSkills filters hideFromDiscovery=true', async () => {
      // The tool consults getExecutableSkills() WITHOUT includeHidden, so
      // any skill that's executable AND hidden is dropped from the search
      // results even if the underlying registry.search() returns it. The
      // executableSet double-check at the result-loop is what enforces this.
      mockRegistry.getExecutableSkills.mockReturnValue([entry('refund', true)]); // 'hidden' NOT in this list
      mockRegistry.search.mockResolvedValueOnce([
        {
          metadata: { name: 'hidden', description: 'an executable hidden skill', tags: [] },
          score: 0.99,
          availableTools: [],
          missingTools: [],
          source: 'local',
        },
        { metadata: describeExecutable(), score: 0.6, availableTools: [], missingTools: [], source: 'local' },
      ]);

      const result = await tool.execute({ queries: ['anything'] });

      expect(result.skills.map((s) => s.name)).toEqual(['refund']);
    });
  });
});
