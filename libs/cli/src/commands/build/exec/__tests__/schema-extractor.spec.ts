import { extractSchemas } from '../cli-runtime/schema-extractor';

// We need to mock require() calls inside extractSchemas.
// The function calls:
//   1. require(bundlePath) — to load the server bundle
//   2. require('@frontmcp/sdk') — to get connect()

const mockClose = jest.fn().mockResolvedValue(undefined);
const mockListTools = jest.fn();
const mockListResources = jest.fn();
const mockListResourceTemplates = jest.fn();
const mockListPrompts = jest.fn();

const mockClient = {
  listTools: mockListTools,
  listResources: mockListResources,
  listResourceTemplates: mockListResourceTemplates,
  listPrompts: mockListPrompts,
  close: mockClose,
};

const mockConnect = jest.fn().mockResolvedValue(mockClient);

jest.mock('@frontmcp/sdk', () => ({
  connect: mockConnect,
}), { virtual: true });

// Mock the bundle path to return a fake module
jest.mock('/fake/bundle.js', () => ({
  default: class FakeServer {},
}), { virtual: true });

jest.mock('/fake/no-default.js', () => ({
  config: { name: 'test' },
}), { virtual: true });

jest.mock('/fake/flags-bundle.js', () => ({
  default: { flags: [process.env['FRONTMCP_SCHEMA_EXTRACT'], process.env['FRONTMCP_BUILD_EXTRACT']] },
}), { virtual: true });

beforeEach(() => {
  jest.clearAllMocks();
  mockConnect.mockResolvedValue(mockClient);
  mockListTools.mockResolvedValue({ tools: [] });
  mockListResources.mockResolvedValue({ resources: [] });
  mockListResourceTemplates.mockResolvedValue({ resourceTemplates: [] });
  mockListPrompts.mockResolvedValue({ prompts: [] });
  mockClose.mockResolvedValue(undefined);
});

describe('extractSchemas file logging (#642)', () => {
  it('disables the file logger while the server boots, then restores the env', async () => {
    const seen: Array<string | undefined> = [];
    mockConnect.mockImplementationOnce(async () => {
      seen.push(process.env['FRONTMCP_LOGS_MAX']);
      return mockClient;
    });
    const before = process.env['FRONTMCP_LOGS_MAX'];
    delete process.env['FRONTMCP_LOGS_MAX'];
    try {
      await extractSchemas('/fake/bundle.js');
      expect(seen).toEqual(['0']);
      expect(process.env['FRONTMCP_LOGS_MAX']).toBeUndefined();
    } finally {
      if (before !== undefined) process.env['FRONTMCP_LOGS_MAX'] = before;
    }
  });

  it('restores a pre-existing FRONTMCP_LOGS_MAX and restores it even when extraction fails', async () => {
    const before = process.env['FRONTMCP_LOGS_MAX'];
    process.env['FRONTMCP_LOGS_MAX'] = '5';
    mockConnect.mockRejectedValueOnce(new Error('boom'));
    try {
      await expect(extractSchemas('/fake/bundle.js')).rejects.toThrow();
      expect(process.env['FRONTMCP_LOGS_MAX']).toBe('5');
    } finally {
      if (before === undefined) delete process.env['FRONTMCP_LOGS_MAX'];
      else process.env['FRONTMCP_LOGS_MAX'] = before;
    }
  });
});

describe('extractSchemas and JWT_SECRET', () => {
  const configured = process.env['JWT_SECRET'];

  beforeEach(() => {
    delete process.env['JWT_SECRET'];
  });

  afterAll(() => {
    if (configured === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = configured;
  });

  it('starts a server with a stand-in, and reads it without one', async () => {
    const seen: Record<string, string | undefined> = {};
    mockConnect.mockImplementationOnce(async () => {
      seen['start'] = process.env['JWT_SECRET'];
      return mockClient;
    });
    mockListTools.mockImplementationOnce(async () => {
      seen['list'] = process.env['JWT_SECRET'];
      return { tools: [] };
    });

    await extractSchemas('/fake/bundle.js', async () => {
      seen['whileBooted'] = process.env['JWT_SECRET'];
    });

    expect(seen).toEqual({ start: expect.stringMatching(/^[0-9a-f]{64}$/), whileBooted: undefined, list: undefined });
    expect(process.env['JWT_SECRET']).toBeUndefined();
  });

  it('takes the stand-in away when the caller stops waiting for the server', async () => {
    const stop = new AbortController();
    mockConnect.mockImplementationOnce(() => {
      stop.abort();
      return new Promise(() => undefined);
    });

    void extractSchemas('/fake/bundle.js', undefined, stop.signal);
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(process.env['JWT_SECRET']).toBeUndefined();
  });
});

describe('extractSchemas flags (#1041)', () => {
  it('loads the bundle as a build reads it, then puts the flags back', async () => {
    await extractSchemas('/fake/flags-bundle.js');

    expect(mockConnect).toHaveBeenCalledWith({ flags: ['1', '1'] }, expect.anything());
    expect(process.env['FRONTMCP_SCHEMA_EXTRACT']).toBeUndefined();
    expect(process.env['FRONTMCP_BUILD_EXTRACT']).toBeUndefined();
  });
});

describe('extractSchemas', () => {
  it('should extract tools with name, description, and inputSchema', async () => {
    mockListTools.mockResolvedValue({
      tools: [
        {
          name: 'search_users',
          description: 'Search for users',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
        {
          name: 'add',
          description: 'Add numbers',
          inputSchema: {
            type: 'object',
            properties: { a: { type: 'number' }, b: { type: 'number' } },
          },
        },
      ],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.tools).toHaveLength(2);
    expect(schema.tools[0]).toEqual({
      name: 'search_users',
      description: 'Search for users',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    });
    expect(schema.tools[1].name).toBe('add');
  });

  it('should extract resources with uri, name, description, and mimeType', async () => {
    mockListResources.mockResolvedValue({
      resources: [
        { uri: 'file://config.json', name: 'Config', description: 'App config', mimeType: 'application/json' },
        { uri: 'file://data.csv' },
      ],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.resources).toHaveLength(2);
    expect(schema.resources[0]).toEqual({
      uri: 'file://config.json',
      name: 'Config',
      description: 'App config',
      mimeType: 'application/json',
    });
    // Falls back to uri as name when name not provided
    expect(schema.resources[1].name).toBe('file://data.csv');
  });

  it('should extract resource templates with uriTemplate, name, and description', async () => {
    mockListResourceTemplates.mockResolvedValue({
      resourceTemplates: [
        { uriTemplate: 'file://users/{id}', name: 'User', description: 'User resource' },
        { uriTemplate: 'file://items/{itemId}' },
      ],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.resourceTemplates).toHaveLength(2);
    expect(schema.resourceTemplates[0]).toEqual({
      uriTemplate: 'file://users/{id}',
      name: 'User',
      description: 'User resource',
    });
    // Falls back to uriTemplate as name
    expect(schema.resourceTemplates[1].name).toBe('file://items/{itemId}');
  });

  it('should extract prompts with name, description, and arguments', async () => {
    mockListPrompts.mockResolvedValue({
      prompts: [
        {
          name: 'code_review',
          description: 'Review code',
          arguments: [
            { name: 'code', description: 'Code to review', required: true },
            { name: 'language', description: 'Programming language' },
          ],
        },
      ],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.prompts).toHaveLength(1);
    expect(schema.prompts[0]).toEqual({
      name: 'code_review',
      description: 'Review code',
      arguments: [
        { name: 'code', description: 'Code to review', required: true },
        { name: 'language', description: 'Programming language' },
      ],
    });
  });

  it('should handle empty results (no tools, resources, prompts)', async () => {
    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.tools).toEqual([]);
    expect(schema.resources).toEqual([]);
    expect(schema.resourceTemplates).toEqual([]);
    expect(schema.prompts).toEqual([]);
  });

  it('should handle listResourceTemplates not available (older SDK)', async () => {
    const clientWithoutTemplates = {
      ...mockClient,
      listResourceTemplates: undefined,
    };
    mockConnect.mockResolvedValue(clientWithoutTemplates);

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.resourceTemplates).toEqual([]);
  });

  it('should handle listTools rejection gracefully', async () => {
    mockListTools.mockRejectedValue(new Error('not supported'));

    const schema = await extractSchemas('/fake/bundle.js');

    // Falls back to empty via .catch()
    expect(schema.tools).toEqual([]);
    expect(schema.resources).toEqual([]);
  });

  it('should handle listResources rejection gracefully', async () => {
    mockListResources.mockRejectedValue(new Error('not supported'));

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.resources).toEqual([]);
  });

  it('should handle listPrompts rejection gracefully', async () => {
    mockListPrompts.mockRejectedValue(new Error('not supported'));

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.prompts).toEqual([]);
  });

  it('should handle listResourceTemplates rejection gracefully', async () => {
    mockListResourceTemplates.mockRejectedValue(new Error('not supported'));

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.resourceTemplates).toEqual([]);
  });

  it('should call client.close() in finally block', async () => {
    await extractSchemas('/fake/bundle.js');
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('should call client.close() even when extraction fails', async () => {
    mockListTools.mockRejectedValue(new Error('fatal'));
    mockListResources.mockRejectedValue(new Error('fatal'));
    mockListPrompts.mockRejectedValue(new Error('fatal'));

    // Promise.all with .catch() on each should still succeed
    const schema = await extractSchemas('/fake/bundle.js');
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(schema.tools).toEqual([]);
  });

  it('should handle close() rejection gracefully', async () => {
    mockClose.mockRejectedValue(new Error('close failed'));

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.tools).toEqual([]);
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('should pass the config/class from bundle to connect()', async () => {
    await extractSchemas('/fake/bundle.js');

    // The mock module has { default: class FakeServer {} }
    // extractSchemas uses mod.default || mod
    expect(mockConnect).toHaveBeenCalledTimes(1);
    const arg = mockConnect.mock.calls[0][0];
    expect(typeof arg).toBe('function'); // It's the class
  });

  it('should handle bundle without default export (uses module itself)', async () => {
    await extractSchemas('/fake/no-default.js');

    expect(mockConnect).toHaveBeenCalledTimes(1);
    const arg = mockConnect.mock.calls[0][0];
    expect(arg).toEqual({ config: { name: 'test' } });
  });

  it('should provide fallback inputSchema when tool has no inputSchema', async () => {
    mockListTools.mockResolvedValue({
      tools: [{ name: 'simple' }],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.tools[0].inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('should provide empty description when tool has no description', async () => {
    mockListTools.mockResolvedValue({
      tools: [{ name: 'nodesc', inputSchema: { type: 'object' } }],
    });

    const schema = await extractSchemas('/fake/bundle.js');

    expect(schema.tools[0].description).toBe('');
  });

  describe('capabilities detection', () => {
    it('should detect skills capability from skill:// resource templates', async () => {
      mockListResourceTemplates.mockResolvedValue({
        resourceTemplates: [
          { uriTemplate: 'skill://{+skillPath}/SKILL.md', name: 'sep2640-skill-md' },
          { uriTemplate: 'skill://{+skillPath}/{+filePath}', name: 'sep2640-skill-file' },
        ],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.skills).toBe(true);
      expect(schema.capabilities.jobs).toBe(false);
      expect(schema.capabilities.workflows).toBe(false);
    });

    it('should detect jobs capability from execute-job tool', async () => {
      mockListTools.mockResolvedValue({
        tools: [
          { name: 'execute-job', description: 'Execute job' },
          { name: 'get-job-status', description: 'Job status' },
        ],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.jobs).toBe(true);
      expect(schema.capabilities.skills).toBe(false);
      expect(schema.capabilities.workflows).toBe(false);
    });

    it('should detect workflows capability from execute-workflow tool', async () => {
      mockListTools.mockResolvedValue({
        tools: [
          { name: 'execute-workflow', description: 'Execute workflow' },
          { name: 'get-workflow-status', description: 'Workflow status' },
        ],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.workflows).toBe(true);
      expect(schema.capabilities.skills).toBe(false);
      expect(schema.capabilities.jobs).toBe(false);
    });

    it('should set all capabilities to false when no system tools present', async () => {
      mockListTools.mockResolvedValue({
        tools: [{ name: 'my_tool', description: 'My tool' }],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities).toEqual({ skills: false, jobs: false, workflows: false });
    });

    it('should detect skills capability from a single skill:// resource template', async () => {
      mockListResourceTemplates.mockResolvedValue({
        resourceTemplates: [{ uriTemplate: 'skill://{+skillPath}/SKILL.md', name: 'sep2640-skill-md' }],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.skills).toBe(true);
    });

    it('should detect jobs capability from get-job-status only (without execute-job)', async () => {
      mockListTools.mockResolvedValue({
        tools: [{ name: 'get-job-status', description: 'Job status' }],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.jobs).toBe(true);
    });

    it('should detect workflows capability from get-workflow-status only (without execute-workflow)', async () => {
      mockListTools.mockResolvedValue({
        tools: [{ name: 'get-workflow-status', description: 'Workflow status' }],
      });

      const schema = await extractSchemas('/fake/bundle.js');
      expect(schema.capabilities.workflows).toBe(true);
    });
  });

  describe('listTools array format', () => {
    it('should handle listTools returning array directly (not {tools:[]})', async () => {
      mockListTools.mockResolvedValue([
        { name: 'direct_tool', description: 'Direct' },
      ]);

      const schema = await extractSchemas('/fake/bundle.js');

      expect(schema.tools).toHaveLength(1);
      expect(schema.tools[0].name).toBe('direct_tool');
      expect(schema.tools[0].description).toBe('Direct');
    });

    it('should handle listTools returning object without .tools property', async () => {
      mockListTools.mockResolvedValue({ data: 'something' });

      const schema = await extractSchemas('/fake/bundle.js');

      expect(schema.tools).toEqual([]);
    });
  });

  describe('jobs extraction', () => {
    it('should extract jobs when capability is detected', async () => {
      mockListTools.mockResolvedValue({
        tools: [
          { name: 'execute-job', description: 'Execute' },
          { name: 'get-job-status', description: 'Status' },
        ],
      });

      const mockListJobs = jest.fn().mockResolvedValue({
        jobs: [
          { name: 'cleanup', description: 'Cleanup job', inputSchema: { type: 'object' }, tags: ['maintenance'] },
        ],
        count: 1,
      });
      mockConnect.mockResolvedValue({ ...mockClient, listJobs: mockListJobs });

      const schema = await extractSchemas('/fake/bundle.js');

      expect(schema.capabilities.jobs).toBe(true);
      expect(schema.jobs).toHaveLength(1);
      expect(schema.jobs[0].name).toBe('cleanup');
      expect(schema.jobs[0].tags).toEqual(['maintenance']);
    });

    it('should default to empty jobs when listJobs fails', async () => {
      mockListTools.mockResolvedValue({
        tools: [
          { name: 'execute-job', description: 'Execute' },
          { name: 'get-job-status', description: 'Status' },
        ],
      });

      const mockListJobs = jest.fn().mockRejectedValue(new Error('not available'));
      mockConnect.mockResolvedValue({ ...mockClient, listJobs: mockListJobs });

      const schema = await extractSchemas('/fake/bundle.js');

      expect(schema.capabilities.jobs).toBe(true);
      expect(schema.jobs).toEqual([]);
    });

    it('should skip jobs extraction when listJobs is not available on client', async () => {
      mockListTools.mockResolvedValue({
        tools: [
          { name: 'execute-job', description: 'Execute' },
          { name: 'get-job-status', description: 'Status' },
        ],
      });

      // Client without listJobs method
      mockConnect.mockResolvedValue({ ...mockClient });

      const schema = await extractSchemas('/fake/bundle.js');

      expect(schema.capabilities.jobs).toBe(true);
      expect(schema.jobs).toEqual([]);
    });
  });
});

describe('extractSchemas - SDK errors', () => {
  it('should throw when @frontmcp/sdk require fails', async () => {
    jest.resetModules();
    jest.doMock('@frontmcp/sdk', () => { throw new Error('Cannot find module'); }, { virtual: true });
    jest.doMock('/fake/bundle.js', () => ({ default: class {} }), { virtual: true });

    const { extractSchemas: isolatedExtract } = require('../cli-runtime/schema-extractor');

    await expect(isolatedExtract('/fake/bundle.js'))
      .rejects.toThrow('@frontmcp/sdk is required');
  });

  it('should throw when SDK has no connect()', async () => {
    jest.resetModules();
    jest.doMock('@frontmcp/sdk', () => ({ other: true }), { virtual: true });
    jest.doMock('/fake/bundle.js', () => ({ default: class {} }), { virtual: true });

    const { extractSchemas: isolatedExtract } = require('../cli-runtime/schema-extractor');

    await expect(isolatedExtract('/fake/bundle.js'))
      .rejects.toThrow('@frontmcp/sdk is required');
  });

  it('should use sdk.direct.connect when sdk.connect is not available', async () => {
    jest.resetModules();

    const mockDirectConnect = jest.fn().mockResolvedValue({
      listTools: jest.fn().mockResolvedValue({ tools: [{ name: 'tool1', description: 'Test' }] }),
      listResources: jest.fn().mockResolvedValue({ resources: [] }),
      listResourceTemplates: undefined,
      listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
      close: jest.fn().mockResolvedValue(undefined),
    });
    jest.doMock('@frontmcp/sdk', () => ({
      direct: { connect: mockDirectConnect },
    }), { virtual: true });
    jest.doMock('/fake/bundle.js', () => ({ default: class FakeServer {} }), { virtual: true });

    const { extractSchemas: isolatedExtract } = require('../cli-runtime/schema-extractor');
    const schema = await isolatedExtract('/fake/bundle.js');

    expect(mockDirectConnect).toHaveBeenCalledTimes(1);
    expect(schema.tools).toHaveLength(1);
    expect(schema.tools[0].name).toBe('tool1');
  });
});

describe('extractSchemas manifest', () => {
  async function extractWith(sdk: Record<string, unknown>) {
    jest.resetModules();
    jest.doMock('@frontmcp/sdk', () => ({ connect: mockConnect, ...sdk }), { virtual: true });
    jest.doMock('/fake/bundle.js', () => ({ default: class FakeServer {} }), { virtual: true });
    const { extractSchemas: isolatedExtract } = require('../cli-runtime/schema-extractor');
    return (await isolatedExtract('/fake/bundle.js')) as Awaited<ReturnType<typeof extractSchemas>>;
  }

  it('builds the manifest of the bundle and lints it', async () => {
    const manifest = { manifestVersion: 1, tools: [], skills: [] };
    const findings = [{ rule: 'missing-description', message: 'Tool "x" has no description.' }];
    const buildManifest = jest.fn().mockResolvedValue(manifest);
    const lintServerManifest = jest.fn().mockReturnValue(findings);

    const result = await extractWith({ buildManifest, lintServerManifest });

    expect(result.manifest).toBe(manifest);
    expect(result.manifestFindings).toBe(findings);
    expect(buildManifest).toHaveBeenCalledWith(expect.any(Function));
    expect(lintServerManifest).toHaveBeenCalledWith(manifest);
  });

  it("builds the manifest before listing, so a remote app's tools discovered by a list stay out of it", async () => {
    const buildManifest = jest.fn().mockResolvedValue({ manifestVersion: 1, tools: [], skills: [] });

    await extractWith({ buildManifest, lintServerManifest: jest.fn().mockReturnValue([]) });

    expect(buildManifest.mock.invocationCallOrder[0]).toBeLessThan(mockListTools.mock.invocationCallOrder[0]);
  });

  it('boots the server only to read it when the SDK builds manifests, in CLI mode otherwise', async () => {
    await extractWith({ buildManifest: jest.fn().mockResolvedValue({}), lintServerManifest: jest.fn() });
    expect(mockConnect).toHaveBeenLastCalledWith(expect.any(Function), { mode: 'manifest' });

    await extractWith({});
    expect(mockConnect).toHaveBeenLastCalledWith(expect.any(Function), { mode: 'cli' });
  });

  it('says why there is no manifest when the SDK builds none, or building it fails', async () => {
    expect((await extractWith({})).manifestError).toBe(
      'the installed @frontmcp/sdk does not build manifests; upgrade it',
    );

    const failed = await extractWith({
      buildManifest: jest.fn().mockRejectedValue(new Error('no scopes')),
      lintServerManifest: jest.fn(),
    });
    expect(failed).toEqual(expect.objectContaining({ manifestError: 'no scopes', tools: [] }));
    expect(failed.manifest).toBeUndefined();

    const thrown = await extractWith({ buildManifest: jest.fn().mockRejectedValue('not an error'), lintServerManifest: jest.fn() });
    expect(thrown.manifestError).toBe('not an error');
  });
});
