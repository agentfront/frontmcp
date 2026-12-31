/**
 * DirectClientImpl Tests
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureDir, mkdtemp, rm, symlink, writeFile } from '@frontmcp/utils';

import type { Scope } from '../../scope/scope.instance';
import { readSkillFilesWith, type SkillFileReader } from '../../skill/skill-files';
import {
  SkillsListResultSchema,
  SkillsLoadResultSchema,
  SkillsSearchResultSchema,
} from '../../transport/mcp-handlers/skills-mcp.types';
import { DirectClientImpl } from '../direct-client';

// Mock @frontmcp/utils
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  randomUUID: jest.fn(() => 'mock-uuid-1234'),
  randomBytes: jest.fn(() => new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08])),
  bytesToHex: jest.fn((bytes: Uint8Array) =>
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  ),
}));

// Mock client transport
const mockClientTransport = {
  start: jest.fn(),
  close: jest.fn(),
};

const mockServerClose = jest.fn().mockResolvedValue(undefined);

// Mock createInMemoryServer
jest.mock('../../transport/in-memory-server', () => ({
  createInMemoryServer: jest.fn().mockResolvedValue({
    clientTransport: mockClientTransport,
    setAuthInfo: jest.fn(),
    close: mockServerClose,
  }),
}));

// Mock MCP SDK Client - defined before jest.mock to allow hoisting
const mockMcpClient = {
  connect: jest.fn().mockResolvedValue(undefined),
  close: jest.fn().mockResolvedValue(undefined),
  getServerVersion: jest.fn().mockReturnValue({ name: 'test-server', version: '1.0.0' }),
  getServerCapabilities: jest.fn().mockReturnValue({ tools: { listChanged: true } }),
  listTools: jest.fn().mockResolvedValue({
    tools: [
      {
        name: 'get_weather',
        description: 'Get weather',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }),
  callTool: jest.fn().mockResolvedValue({
    content: [{ type: 'text', text: '{"temperature": 72}' }],
  }),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
  readResource: jest.fn().mockResolvedValue({ contents: [] }),
  listResourceTemplates: jest.fn().mockResolvedValue({ resourceTemplates: [] }),
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  getPrompt: jest.fn().mockResolvedValue({ messages: [] }),
  // New methods for skills, elicitation, completion, subscriptions, and logging
  request: jest.fn().mockResolvedValue({}),
  complete: jest.fn().mockResolvedValue({ completion: { values: [], total: 0 } }),
  subscribeResource: jest.fn().mockResolvedValue(undefined),
  unsubscribeResource: jest.fn().mockResolvedValue(undefined),
  setLoggingLevel: jest.fn().mockResolvedValue(undefined),
  setNotificationHandler: jest.fn(),
  setRequestHandler: jest.fn(),
};

// MockClient defined inside the mock factory to avoid hoisting issues
// (jest.mock is hoisted, but accessing outer variables before they're defined causes errors)
jest.mock('@frontmcp/protocol/client', () => ({
  ...jest.requireActual('@frontmcp/protocol/client'),
  Client: jest.fn().mockImplementation(() => mockMcpClient),
}));

// Import the mocked Client to use in tests for assertions

const { Client: MockClient } = require('@frontmcp/protocol/client');

describe('DirectClientImpl', () => {
  // Minimal mock scope
  const createMockScope = (): Partial<Scope> => ({
    tools: {
      hasAny: () => true,
      getCapabilities: () => ({ tools: { listChanged: true } }),
    } as Scope['tools'],
    resources: {
      hasAny: () => false,
      getCapabilities: () => ({}),
    } as Scope['resources'],
    prompts: {
      hasAny: () => false,
      getCapabilities: () => ({}),
    } as Scope['prompts'],
    agents: {
      hasAny: () => false,
      getCapabilities: () => ({}),
    } as Scope['agents'],
    apps: {
      getApps: () => [],
    } as unknown as Scope['apps'],
    notifications: {
      registerServer: jest.fn(),
      unregisterServer: jest.fn(),
    } as unknown as Scope['notifications'],
    metadata: {
      info: { name: 'test-server', version: '1.0.0' },
    } as Scope['metadata'],
    // What a public server's session:verify answers for an opaque token: an anonymous caller
    runFlow: jest.fn().mockResolvedValue({ kind: 'authorized', authorization: { token: '', user: { sub: 'anon:1' } } }),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    MockClient.mockClear();
    mockMcpClient.listTools.mockResolvedValue({
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
    mockMcpClient.callTool.mockResolvedValue({
      content: [{ type: 'text', text: '{"temperature": 72}' }],
    });
    mockMcpClient.getServerVersion.mockReturnValue({ name: 'test-server', version: '1.0.0' });
    mockMcpClient.getServerCapabilities.mockReturnValue({ tools: { listChanged: true } });
  });

  describe('create', () => {
    it('should create a DirectClient instance', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      expect(client).toBeDefined();
      expect(MockClient).toHaveBeenCalled();
      expect(mockMcpClient.connect).toHaveBeenCalledWith(mockClientTransport);
    });

    it('should use default clientInfo when not provided', async () => {
      const mockScope = createMockScope();
      await DirectClientImpl.create(mockScope as Scope);

      expect(MockClient).toHaveBeenCalledWith(
        { name: 'mcp-client', version: '1.0.0' },
        expect.objectContaining({ capabilities: {} }),
      );
    });

    it('should use custom clientInfo when provided', async () => {
      const mockScope = createMockScope();
      await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'custom-agent', version: '2.0.0' },
      });

      expect(MockClient).toHaveBeenCalledWith(
        { name: 'custom-agent', version: '2.0.0' },
        expect.objectContaining({ capabilities: {} }),
      );
    });

    it('declares the elicitation capability when an onElicitation handler is passed', async () => {
      const mockScope = createMockScope();
      await DirectClientImpl.create(mockScope as Scope, {
        onElicitation: async () => ({ action: 'decline' }),
      });

      expect(MockClient).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ capabilities: { elicitation: { form: {}, url: {} } } }),
      );
    });

    it('should generate session ID when not provided', async () => {
      const mockScope = createMockScope();
      const { createInMemoryServer } = await import('../../transport/in-memory-server');

      await DirectClientImpl.create(mockScope as Scope);

      expect(createInMemoryServer).toHaveBeenCalledWith(
        mockScope,
        expect.objectContaining({
          sessionId: 'direct:mock-uuid-1234',
        }),
      );
    });

    it('should use provided session ID', async () => {
      const mockScope = createMockScope();
      const { createInMemoryServer } = await import('../../transport/in-memory-server');

      await DirectClientImpl.create(mockScope as Scope, {
        session: { id: 'custom-session-id' },
      });

      expect(createInMemoryServer).toHaveBeenCalledWith(
        mockScope,
        expect.objectContaining({
          sessionId: 'custom-session-id',
        }),
      );
    });

    it('should pass authToken to in-memory server', async () => {
      const mockScope = createMockScope();
      const { createInMemoryServer } = await import('../../transport/in-memory-server');

      await DirectClientImpl.create(mockScope as Scope, {
        authToken: 'test-token',
      });

      expect(createInMemoryServer).toHaveBeenCalledWith(
        mockScope,
        expect.objectContaining({
          authInfo: expect.objectContaining({
            token: 'test-token',
          }),
        }),
      );
    });

    it('should build user auth info correctly', async () => {
      const mockScope = createMockScope();
      const { createInMemoryServer } = await import('../../transport/in-memory-server');

      await DirectClientImpl.create(mockScope as Scope, {
        session: {
          user: {
            sub: 'user-123',
            email: 'test@example.com',
            name: 'Test User',
          },
        },
      });

      expect(createInMemoryServer).toHaveBeenCalledWith(
        mockScope,
        expect.objectContaining({
          authInfo: expect.objectContaining({
            user: {
              iss: 'direct',
              sub: 'user-123',
              email: 'test@example.com',
              name: 'Test User',
            },
          }),
        }),
      );
    });

    it('should use default sub when not provided in user', async () => {
      const mockScope = createMockScope();
      const { createInMemoryServer } = await import('../../transport/in-memory-server');

      await DirectClientImpl.create(mockScope as Scope, {
        session: {
          user: { email: 'test@example.com' },
        },
      });

      expect(createInMemoryServer).toHaveBeenCalledWith(
        mockScope,
        expect.objectContaining({
          authInfo: expect.objectContaining({
            user: expect.objectContaining({
              iss: 'direct',
              sub: 'direct',
            }),
          }),
        }),
      );
    });

    it('should pass capabilities to MCP client', async () => {
      const mockScope = createMockScope();

      // Use 'roots' which is a valid ClientCapability (not 'tools' which is ServerCapability)
      await DirectClientImpl.create(mockScope as Scope, {
        capabilities: { roots: { listChanged: true } },
      });

      expect(MockClient).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ capabilities: { roots: { listChanged: true } } }),
      );
    });

    it('should throw if server version is not available', async () => {
      mockMcpClient.getServerVersion.mockReturnValueOnce(undefined);
      const mockScope = createMockScope();

      await expect(DirectClientImpl.create(mockScope as Scope)).rejects.toThrow(
        'Failed to get server info from MCP handshake',
      );
    });

    it('should throw if server capabilities are not available', async () => {
      mockMcpClient.getServerCapabilities.mockReturnValueOnce(undefined);
      const mockScope = createMockScope();

      await expect(DirectClientImpl.create(mockScope as Scope)).rejects.toThrow(
        'Failed to get server capabilities from MCP handshake',
      );
    });
  });

  describe('info methods', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
    });

    it('getSessionId should return session ID', () => {
      expect(client.getSessionId()).toBe('direct:mock-uuid-1234');
    });

    it('getClientInfo should return client info', () => {
      expect(client.getClientInfo()).toEqual({ name: 'mcp-client', version: '1.0.0' });
    });

    it('getServerInfo should return server info', () => {
      expect(client.getServerInfo()).toEqual({ name: 'test-server', version: '1.0.0' });
    });

    it('getCapabilities should return server capabilities', () => {
      expect(client.getCapabilities()).toEqual({ tools: { listChanged: true } });
    });

    it('getDetectedPlatform should return detected platform', () => {
      expect(client.getDetectedPlatform()).toBe('raw');
    });
  });

  describe('platform detection', () => {
    it('should detect OpenAI platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'openai-agent', version: '1.0.0' },
      });

      expect(client.getDetectedPlatform()).toBe('openai');
    });

    it('should detect Claude platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'claude', version: '1.0.0' },
      });

      expect(client.getDetectedPlatform()).toBe('claude');
    });

    it('should detect LangChain platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'langchain', version: '1.0.0' },
      });

      expect(client.getDetectedPlatform()).toBe('langchain');
    });

    it('should detect Vercel AI platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'vercel-ai', version: '1.0.0' },
      });

      expect(client.getDetectedPlatform()).toBe('vercel-ai');
    });
  });

  describe('listTools', () => {
    it('should return every page of tools/list', async () => {
      mockMcpClient.listTools.mockImplementation(async (params?: { cursor?: string }) =>
        params?.cursor === 'page-2'
          ? { tools: [{ name: 'second', inputSchema: { type: 'object', properties: {} } }] }
          : { tools: [{ name: 'first', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'page-2' },
      );
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      const tools = (await client.listTools()) as Array<{ name: string }>;

      expect(tools.map((t) => t.name)).toEqual(['first', 'second']);
      expect(mockMcpClient.listTools.mock.calls.map(([params]: [unknown]) => params)).toEqual([
        undefined,
        { cursor: 'page-2' },
      ]);
    });

    it('should format tools for detected platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'openai', version: '1.0.0' },
      });

      const tools = (await client.listTools()) as Array<{ type: string; function: { name: string } }>;

      expect(tools[0]).toHaveProperty('type', 'function');
      expect(tools[0]).toHaveProperty('function');
      expect(tools[0].function.name).toBe('get_weather');
    });

    it('should return raw format for raw platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      const tools = await client.listTools();

      // Raw format is the MCP tools array directly
      expect(Array.isArray(tools)).toBe(true);
      expect(tools[0]).toHaveProperty('name', 'get_weather');
    });
  });

  describe('callTool', () => {
    it('should call MCP client with correct arguments', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      await client.callTool('test_tool', { arg1: 'value1' });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith(
        { name: 'test_tool', arguments: { arg1: 'value1' } },
        undefined,
        undefined,
      );
    });

    it('should ask for progress when onProgress is given', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);
      const onProgress = jest.fn();

      await client.callTool('test_tool', {}, { onProgress });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({ name: 'test_tool', arguments: {} }, undefined, {
        onprogress: onProgress,
      });
    });

    it('should use empty object when no args provided', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      await client.callTool('test_tool');

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({ name: 'test_tool', arguments: {} }, undefined, undefined);
    });

    it('should format result for OpenAI platform', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'openai', version: '1.0.0' },
      });

      const result = await client.callTool('test_tool');

      // OpenAI format is the text the tool sent, a JSON string included (#1705)
      expect(result).toBe('{"temperature": 72}');
    });

    it('should format result for Claude platform', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Hello' }],
      });

      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope, {
        clientInfo: { name: 'claude', version: '1.0.0' },
      });

      const result = await client.callTool('test_tool');

      // Claude format returns content array
      expect(result).toEqual([{ type: 'text', text: 'Hello' }]);
    });
  });

  describe('resource operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
    });

    it('listResources should call MCP client', async () => {
      await client.listResources();
      expect(mockMcpClient.listResources).toHaveBeenCalled();
    });

    it('readResource should call MCP client with uri', async () => {
      await client.readResource('file://test.txt');
      expect(mockMcpClient.readResource).toHaveBeenCalledWith({ uri: 'file://test.txt' });
    });

    it('readSkillTextUri asks for a skill URI by its scheme in lower case and its path as given, and for no other URI', async () => {
      mockMcpClient.readResource.mockResolvedValueOnce({
        contents: [{ uri: 'skill://refunds/SKILL.md', text: '# Refunds' }],
      });

      await expect(client.readSkillTextUri('SKILL://refunds/SKILL.md')).resolves.toBe('# Refunds');

      expect(mockMcpClient.readResource).toHaveBeenLastCalledWith({ uri: 'skill://refunds/SKILL.md' });
      await expect(client.readSkillTextUri('skills://refunds/SKILL.md')).rejects.toThrow('expected a skill:// URI');
    });

    it('listResourceTemplates should call MCP client', async () => {
      await client.listResourceTemplates();
      expect(mockMcpClient.listResourceTemplates).toHaveBeenCalled();
    });
  });

  describe('list pagination', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      client = await DirectClientImpl.create(createMockScope() as Scope);
    });

    afterEach(() => {
      mockMcpClient.listResources.mockReset().mockResolvedValue({ resources: [] });
      mockMcpClient.listResourceTemplates.mockReset().mockResolvedValue({ resourceTemplates: [] });
      mockMcpClient.listPrompts.mockReset().mockResolvedValue({ prompts: [] });
    });

    function twoPages(key: string, first: unknown[], second: unknown[]) {
      return jest.fn(async (params?: { cursor?: string }) =>
        params?.cursor === 'page-2' ? { [key]: second } : { [key]: first, nextCursor: 'page-2' },
      );
    }

    it('listResources, listResourceTemplates and listPrompts return every page without a cursor', async () => {
      mockMcpClient.listResources.mockImplementation(twoPages('resources', [{ uri: 'a://1' }], [{ uri: 'a://2' }]));
      mockMcpClient.listResourceTemplates.mockImplementation(
        twoPages('resourceTemplates', [{ uriTemplate: 'a://{x}' }], [{ uriTemplate: 'b://{x}' }]),
      );
      mockMcpClient.listPrompts.mockImplementation(twoPages('prompts', [{ name: 'p1' }], [{ name: 'p2' }]));

      const resources = await client.listResources();
      const templates = await client.listResourceTemplates();
      const prompts = await client.listPrompts();

      expect(resources.resources.map((r) => r.uri)).toEqual(['a://1', 'a://2']);
      expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual(['a://{x}', 'b://{x}']);
      expect(prompts.prompts.map((p) => p.name)).toEqual(['p1', 'p2']);
      expect(resources.nextCursor).toBeUndefined();
      expect(templates.nextCursor).toBeUndefined();
      expect(prompts.nextCursor).toBeUndefined();
    });

    it('sends the cursor of the previous page on the follow-up request', async () => {
      const listResources = twoPages('resources', [{ uri: 'a://1' }], [{ uri: 'a://2' }]);
      mockMcpClient.listResources.mockImplementation(listResources);

      await client.listResources();

      expect(listResources.mock.calls.map(([params]) => params)).toEqual([undefined, { cursor: 'page-2' }]);
    });
  });

  describe('prompt operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
    });

    it('listPrompts should call MCP client', async () => {
      await client.listPrompts();
      expect(mockMcpClient.listPrompts).toHaveBeenCalled();
    });

    it('getPrompt should call MCP client with name and args', async () => {
      await client.getPrompt('test-prompt', { arg: 'value' });
      expect(mockMcpClient.getPrompt).toHaveBeenCalledWith({
        name: 'test-prompt',
        arguments: { arg: 'value' },
      });
    });

    it('getPrompt should handle undefined args', async () => {
      await client.getPrompt('test-prompt');
      expect(mockMcpClient.getPrompt).toHaveBeenCalledWith({
        name: 'test-prompt',
        arguments: undefined,
      });
    });
  });

  describe('close', () => {
    it('should close MCP client and server', async () => {
      const mockScope = createMockScope();
      const client = await DirectClientImpl.create(mockScope as Scope);

      await client.close();

      expect(mockMcpClient.close).toHaveBeenCalled();
      expect(mockServerClose).toHaveBeenCalled();
    });
  });

  describe('skills operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.request.mockClear();
    });

    it('searchSkills should call MCP client with correct request', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        total: 0,
        hasMore: false,
        guidance: 'No results',
      });

      await client.searchSkills('test query', { limit: 5, tags: ['tag1'] });

      expect(mockMcpClient.request).toHaveBeenCalledWith(
        {
          method: 'frontmcp/skills/search',
          params: {
            query: 'test query',
            limit: 5,
            tags: ['tag1'],
          },
        },
        expect.anything(),
      );
    });

    it('searchSkills should pass SkillsSearchResultSchema as response schema', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        total: 0,
        hasMore: false,
        guidance: 'No results',
      });

      await client.searchSkills('query');

      const schema = mockMcpClient.request.mock.calls[0][1];
      expect(schema).toBe(SkillsSearchResultSchema);
      expect(typeof schema.safeParse).toBe('function');
    });

    it('loadSkills should call MCP client with correct request', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        summary: { totalSkills: 0, totalTools: 0, allToolsAvailable: true },
        nextSteps: 'No skills loaded',
      });

      await client.loadSkills(['skill-1', 'skill-2'], { format: 'full' });

      expect(mockMcpClient.request).toHaveBeenCalledWith(
        {
          method: 'frontmcp/skills/load',
          params: {
            skillIds: ['skill-1', 'skill-2'],
            format: 'full',
          },
        },
        expect.anything(),
      );
    });

    it('loadSkills should pass SkillsLoadResultSchema as response schema', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        summary: { totalSkills: 0, totalTools: 0, allToolsAvailable: true },
        nextSteps: 'No skills loaded',
      });

      await client.loadSkills(['skill-1']);

      const schema = mockMcpClient.request.mock.calls[0][1];
      expect(schema).toBe(SkillsLoadResultSchema);
      expect(typeof schema.safeParse).toBe('function');
    });

    it('listSkills should call MCP client with correct request', async () => {
      mockMcpClient.request.mockResolvedValueOnce({ skills: [] });

      await client.listSkills({ cursor: 'b2Zmc2V0OjEw' });

      expect(mockMcpClient.request).toHaveBeenCalledWith(
        {
          method: 'skills/list',
          params: { cursor: 'b2Zmc2V0OjEw' },
        },
        expect.anything(),
      );
    });

    it('listSkills should pass SkillsListResultSchema as response schema', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        total: 0,
        hasMore: false,
      });

      await client.listSkills();

      const schema = mockMcpClient.request.mock.calls[0][1];
      expect(schema).toBe(SkillsListResultSchema);
      expect(typeof schema.safeParse).toBe('function');
    });

    it('listSkills should handle undefined options', async () => {
      mockMcpClient.request.mockResolvedValueOnce({
        skills: [],
        total: 0,
        hasMore: false,
      });

      await client.listSkills();

      expect(mockMcpClient.request).toHaveBeenCalledWith(
        {
          method: 'skills/list',
          params: {},
        },
        expect.anything(),
      );
    });
  });

  describe('elicitation operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.request.mockClear();
    });

    it('onElicitation should register handler and return unsubscribe function', async () => {
      const handler = jest.fn().mockResolvedValue({ action: 'accept', content: {} });

      const unsubscribe = client.onElicitation(handler);

      expect(typeof unsubscribe).toBe('function');
    });

    it('onElicitation unsubscribe should clear handler so it is not called', async () => {
      // Track the request handler registered via setRequestHandler
      let elicitationRequestHandler:
        ((request: { params?: unknown }) => Promise<{ action: string; content?: unknown }>) | undefined;

      mockMcpClient.setRequestHandler = jest.fn((schema: unknown, handler: unknown) => {
        elicitationRequestHandler = handler as typeof elicitationRequestHandler;
      });

      // Re-create client to trigger setupNotificationHandlers
      const mockScope = createMockScope();
      const newClient = await DirectClientImpl.create(mockScope as Scope);

      const handler = jest.fn().mockResolvedValue({ action: 'accept', content: {} });

      // Subscribe and then immediately unsubscribe
      const unsubscribe = newClient.onElicitation(handler);
      unsubscribe();

      // Simulate receiving an elicitation request after unsubscribe
      if (elicitationRequestHandler) {
        const result = await elicitationRequestHandler({
          params: {
            elicitId: 'test-elicit-after-unsubscribe',
            message: 'Should be declined',
            requestedSchema: { type: 'object' },
            mode: 'form',
          },
        });

        // Should auto-decline since handler was cleared
        expect(result).toEqual({ action: 'decline' });
      }

      // Verify handler was NOT called
      expect(handler).not.toHaveBeenCalled();
    });

    it('submitElicitationResult should call the sendElicitationResult tool and return its result', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'closed' }] });

      const result = await client.submitElicitationResult('elicit-123', { action: 'accept', content: { value: 42 } });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith(
        {
          name: 'sendElicitationResult',
          arguments: { elicitId: 'elicit-123', action: 'accept', content: { value: 42 } },
        },
        undefined,
        undefined,
      );
      expect(result).toEqual({ content: [{ type: 'text', text: 'closed' }] });
    });

    it('submitElicitationResult should handle decline response', async () => {
      await client.submitElicitationResult('elicit-456', { action: 'decline' });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith(
        { name: 'sendElicitationResult', arguments: { elicitId: 'elicit-456', action: 'decline' } },
        undefined,
        undefined,
      );
    });

    it('should invoke registered elicitation handler on request', async () => {
      // Track the request handler registered via setRequestHandler
      let elicitationRequestHandler:
        ((request: { params?: unknown }) => Promise<{ action: string; content?: unknown }>) | undefined;

      // Mock setRequestHandler to capture the elicitation handler
      mockMcpClient.setRequestHandler = jest.fn((schema: unknown, handler: unknown) => {
        // The schema is the ElicitRequestSchema from MCP SDK
        elicitationRequestHandler = handler as typeof elicitationRequestHandler;
      });

      // Re-create client to trigger setupNotificationHandlers
      const mockScope = createMockScope();
      const newClient = await DirectClientImpl.create(mockScope as Scope);

      // Register an elicitation handler
      const handler = jest.fn().mockResolvedValue({ action: 'accept', content: { approved: true } });
      newClient.onElicitation(handler);

      // Simulate receiving an elicitation request and await the result
      const expiresAt = Date.now() + 60000;
      expect(elicitationRequestHandler).toBeDefined();
      if (elicitationRequestHandler) {
        const result = await elicitationRequestHandler({
          params: {
            message: 'Please confirm',
            requestedSchema: { type: 'object' },
            mode: 'form',
            _meta: { 'frontmcp/elicitation': { elicitId: 'test-elicit-123', expiresAt } },
          },
        });

        // Verify the result returned by the handler
        expect(result).toEqual({ action: 'accept', content: { approved: true } });
      }

      // Verify handler was called with the request
      expect(handler).toHaveBeenCalledWith({
        elicitId: 'test-elicit-123',
        expiresAt,
        message: 'Please confirm',
        requestedSchema: { type: 'object' },
        mode: 'form',
      });
    });
  });

  describe('completion operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.complete.mockClear();
    });

    it('complete should call MCP client with prompt ref', async () => {
      mockMcpClient.complete.mockResolvedValueOnce({
        completion: { values: ['value1', 'value2'], total: 2 },
      });

      await client.complete({
        ref: { type: 'ref/prompt', name: 'test-prompt' },
        argument: { name: 'arg1', value: 'val' },
      });

      expect(mockMcpClient.complete).toHaveBeenCalledWith({
        ref: { type: 'ref/prompt', name: 'test-prompt' },
        argument: { name: 'arg1', value: 'val' },
      });
    });

    it('complete should call MCP client with resource ref', async () => {
      mockMcpClient.complete.mockResolvedValueOnce({
        completion: { values: [], total: 0 },
      });

      await client.complete({
        ref: { type: 'ref/resource', uri: 'file://test.txt' },
        argument: { name: 'path', value: '/src' },
      });

      expect(mockMcpClient.complete).toHaveBeenCalledWith({
        ref: { type: 'ref/resource', uri: 'file://test.txt' },
        argument: { name: 'path', value: '/src' },
      });
    });
  });

  describe('resource subscription operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.subscribeResource.mockClear();
      mockMcpClient.unsubscribeResource.mockClear();
    });

    it('subscribeResource should call MCP client with uri', async () => {
      await client.subscribeResource('file://test.txt');

      expect(mockMcpClient.subscribeResource).toHaveBeenCalledWith({ uri: 'file://test.txt' });
    });

    it('unsubscribeResource should call MCP client with uri', async () => {
      await client.unsubscribeResource('file://test.txt');

      expect(mockMcpClient.unsubscribeResource).toHaveBeenCalledWith({ uri: 'file://test.txt' });
    });

    it('onResourceUpdated should register handler and return unsubscribe function', () => {
      const handler = jest.fn();

      const unsubscribe = client.onResourceUpdated(handler);

      expect(typeof unsubscribe).toBe('function');
    });

    it('onResourceUpdated unsubscribe should remove handler so it is not called', async () => {
      // Track the notification handler registered via setNotificationHandler
      let resourceUpdateHandler: ((notification: { params?: { uri?: string } }) => void) | undefined;

      mockMcpClient.setNotificationHandler = jest.fn((schema: unknown, handler: unknown) => {
        // Capture the resource update handler
        resourceUpdateHandler = handler as typeof resourceUpdateHandler;
      });

      // Re-create client to trigger setupNotificationHandlers
      const mockScope = createMockScope();
      const newClient = await DirectClientImpl.create(mockScope as Scope);

      const handler = jest.fn();

      // Subscribe and then immediately unsubscribe
      const unsubscribe = newClient.onResourceUpdated(handler);
      unsubscribe();

      // Simulate receiving a resource update notification after unsubscribe
      if (resourceUpdateHandler) {
        resourceUpdateHandler({
          params: { uri: 'file://should-not-trigger-handler.txt' },
        });
      }

      // Verify handler was NOT called
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('logging operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.setLoggingLevel.mockClear();
    });

    it('setLogLevel should call MCP client with level', async () => {
      await client.setLogLevel('debug');

      expect(mockMcpClient.setLoggingLevel).toHaveBeenCalledWith('debug');
    });

    it('setLogLevel should handle various log levels', async () => {
      const levels = ['debug', 'info', 'warning', 'error', 'critical'] as const;

      for (const level of levels) {
        mockMcpClient.setLoggingLevel.mockClear();
        await client.setLogLevel(level);
        expect(mockMcpClient.setLoggingLevel).toHaveBeenCalledWith(level);
      }
    });
  });

  describe('job operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.callTool.mockClear();
    });

    it('listJobs should call list_jobs tool', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"jobs":[]}' }],
      });

      const result = await client.listJobs();

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'list_jobs',
        arguments: {},
      });
      expect(result).toEqual({ jobs: [] });
    });

    it('listJobs should pass options to tool arguments', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"jobs":[],"total":0}' }],
      });

      await client.listJobs({ tags: ['batch'] });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'list_jobs',
        arguments: { tags: ['batch'] },
      });
    });

    it('executeJob should call execute_job tool with name and input', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"run-1","status":"completed"}' }],
      });

      const result = await client.executeJob('process-data', { payload: 'test' });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'execute_job',
        arguments: { name: 'process-data', input: { payload: 'test' }, background: false },
      });
      expect(result).toEqual({ runId: 'run-1', status: 'completed' });
    });

    it('executeJob should support background option', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"run-2"}' }],
      });

      await client.executeJob('process-data', {}, { background: true });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'execute_job',
        arguments: { name: 'process-data', input: {}, background: true },
      });
    });

    it('executeJob should default input to empty object', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"run-3"}' }],
      });

      await client.executeJob('process-data');

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'execute_job',
        arguments: { name: 'process-data', input: {}, background: false },
      });
    });

    it('getJobStatus should call get_job_status tool', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"run-1","status":"completed","result":{"data":1}}' }],
      });

      const result = await client.getJobStatus('run-1');

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'get_job_status',
        arguments: { runId: 'run-1' },
      });
      expect(result).toEqual({ runId: 'run-1', status: 'completed', result: { data: 1 } });
    });

    it('should throw when tool returns no text content', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'image', data: 'abc' }],
      });

      await expect(client.listJobs()).rejects.toThrow('No text content from list_jobs');
    });

    it('should throw when tool returns empty content', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [],
      });

      await expect(client.executeJob('test')).rejects.toThrow('No text content from execute_job');
    });
  });

  describe('workflow operations', () => {
    let client: Awaited<ReturnType<typeof DirectClientImpl.create>>;

    beforeEach(async () => {
      const mockScope = createMockScope();
      client = await DirectClientImpl.create(mockScope as Scope);
      mockMcpClient.callTool.mockClear();
    });

    it('listWorkflows should call list_workflows tool', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"workflows":[]}' }],
      });

      const result = await client.listWorkflows();

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'list_workflows',
        arguments: {},
      });
      expect(result).toEqual({ workflows: [] });
    });

    it('executeWorkflow should call execute_workflow tool', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"wf-1","status":"running"}' }],
      });

      const result = await client.executeWorkflow('my-workflow', { step: 'start' }, { background: true });

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'execute_workflow',
        arguments: { name: 'my-workflow', input: { step: 'start' }, background: true },
      });
      expect(result).toEqual({ runId: 'wf-1', status: 'running' });
    });

    it('executeWorkflow should default input and background', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"wf-2"}' }],
      });

      await client.executeWorkflow('my-workflow');

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'execute_workflow',
        arguments: { name: 'my-workflow', input: {}, background: false },
      });
    });

    it('getWorkflowStatus should call get_workflow_status tool', async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"runId":"wf-1","status":"completed"}' }],
      });

      const result = await client.getWorkflowStatus('wf-1');

      expect(mockMcpClient.callTool).toHaveBeenCalledWith({
        name: 'get_workflow_status',
        arguments: { runId: 'wf-1' },
      });
      expect(result).toEqual({ runId: 'wf-1', status: 'completed' });
    });
  });
  describe('collectSkillAssets', () => {
    let workDir: string;
    let cwdSpy: jest.SpyInstance;

    type SkillStubOptions = {
      name: string;
      instructions: unknown;
      baseDir?: string;
      loaded?: string | Error;
      resources?: Record<string, string>;
    };

    const skillStub = ({ name, instructions, baseDir, loaded, resources }: SkillStubOptions) => ({
      metadata: { name, description: `${name} description`, instructions },
      getBaseDir: () => baseDir,
      getResources: () => resources,
      loadInstructions: jest.fn(() =>
        loaded instanceof Error ? Promise.reject(loaded) : Promise.resolve(loaded ?? ''),
      ),
    });

    const collect = async (skills: ReturnType<typeof skillStub>[], bundleVersions: Record<string, string> = {}) => {
      const loadSkill = async (id: string) => ({ skill: { bundleVersion: bundleVersions[id] } });
      const logger = { warn: jest.fn() };
      const scope = { ...createMockScope(), logger, skills: { getSkills: () => skills, loadSkill } };
      const client = await DirectClientImpl.create(scope as unknown as Scope);
      return (await client.collectSkillAssets()).entries;
    };

    beforeEach(async () => {
      workDir = await mkdtemp(join(tmpdir(), 'collect-skill-assets-'));
      cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(workDir);
    });

    afterEach(async () => {
      cwdSpy.mockRestore();
      await rm(workDir, { recursive: true, force: true });
    });

    it('captures inline instructions as content, since there is no file to point at', async () => {
      const inline = '# Math\n\nAdd numbers carefully.';
      const [entry] = await collect([skillStub({ name: 'math-helper', instructions: inline, loaded: inline })]);

      expect(entry.instructionContent).toBe(inline);
      expect(entry.instructionFile).toBeUndefined();
    });

    it('marks a skill a plugin registered at runtime from a bundle with its bundle version', async () => {
      const entries = await collect(
        [
          skillStub({ name: 'Invoices', instructions: '# Invoices', loaded: '# Invoices' }),
          skillStub({ name: 'math-helper', instructions: '# Math', loaded: '# Math' }),
        ],
        { Invoices: '1.4.0' },
      );

      expect(entries.map((entry) => [entry.skillName, entry.bundleVersion])).toEqual([
        ['Invoices', '1.4.0'],
        ['math-helper', undefined],
      ]);
    });

    it('captures url instructions from the already-loaded skill', async () => {
      const fetched = '# Remote\n\nFetched at boot.';
      const skill = skillStub({
        name: 'remote',
        instructions: { url: 'https://example.com/SKILL.md' },
        loaded: fetched,
      });

      const [entry] = await collect([skill]);

      expect(entry.instructionContent).toBe(fetched);
      expect(skill.loadInstructions).toHaveBeenCalledTimes(1);
    });

    it('keeps file-based instructions on the raw file so user frontmatter survives', async () => {
      const skillDir = join(workDir, 'greeting');
      await ensureDir(skillDir);
      await writeFile(join(skillDir, 'SKILL.md'), '---\nallowed-tools: Read\n---\nbody');
      const skill = skillStub({ name: 'greeting', instructions: { file: './SKILL.md' }, baseDir: skillDir });

      const [entry] = await collect([skill]);

      expect(entry.instructionFile).toBe(join(skillDir, 'SKILL.md'));
      expect(entry.instructionContent).toBeUndefined();
      expect(skill.loadInstructions).not.toHaveBeenCalled();
    });

    it('leaves out a resource folder that is hidden in the folder of the skill, itself or behind a link', async () => {
      const baseDir = join(workDir, '.agents', 'skill');
      for (const name of ['.private', 'docs']) await ensureDir(join(baseDir, name));
      await symlink('.private', join(baseDir, 'linked'));
      const resources = { references: './linked', examples: './.private', assets: './docs' };

      const [entry] = await collect([skillStub({ name: 'greeting', instructions: 'Hi', baseDir, resources })]);

      expect(entry.resources).toEqual({ assets: join(baseDir, 'docs') });
    });

    it('looks at the disk, not at the files that a Worker build reads', async () => {
      const baseDir = join(workDir, 'review');
      for (const name of ['.private', 'docs']) await ensureDir(join(baseDir, name));
      await symlink('.private', join(baseDir, 'linked'));
      const resources = { references: './docs', scripts: './linked' };
      const bundled = { realpath: jest.fn().mockRejectedValue(new Error('not in the bundle')) };
      readSkillFilesWith(bundled as unknown as SkillFileReader);
      try {
        const [entry] = await collect([skillStub({ name: 'review', instructions: 'Read.', baseDir, resources })]);

        expect(entry.resources).toEqual({ references: join(baseDir, 'docs') });
        expect(bundled.realpath).not.toHaveBeenCalled();
      } finally {
        readSkillFilesWith();
      }
    });

    it('keeps a folder that the skill declares outside its own, whatever the names above it', async () => {
      const [baseDir, outside] = [join(workDir, 'skill'), join(workDir, '.local', 'docs')];
      for (const dir of [baseDir, outside]) await ensureDir(dir);
      await symlink(outside, join(baseDir, 'linked'));
      const resources = { references: outside, examples: '../.local/docs', assets: './linked' };

      const [entry] = await collect([skillStub({ name: 'greeting', instructions: 'Hi', baseDir, resources })]);

      expect(entry.resources).toEqual({ references: outside, examples: outside });
    });

    it('leaves content unset when a non-file skill fails to load, instead of throwing', async () => {
      const skill = skillStub({
        name: 'remote',
        instructions: { url: 'https://example.com/SKILL.md' },
        loaded: new Error('fetch failed'),
      });

      const [entry] = await collect([skill]);

      expect(entry.skillName).toBe('remote');
      expect(entry.instructionContent).toBeUndefined();
    });

    it("does not hand one skill another skill's SKILL.md when baseDir resolves wrong", async () => {
      for (const name of ['alpha', 'beta']) {
        const dir = join(workDir, 'src', 'skills', name);
        await ensureDir(join(dir, 'references'));
        await writeFile(join(dir, 'SKILL.md'), `${name} body`);
        await writeFile(join(dir, 'references', 'guide.md'), `${name} reference`);
      }
      const wrongBaseDir = join(workDir, 'dist', 'nowhere');
      const skills = ['alpha', 'beta'].map((name) =>
        skillStub({
          name,
          instructions: { file: './SKILL.md' },
          baseDir: wrongBaseDir,
          resources: { references: './references' },
        }),
      );

      const entries = await collect(skills);
      const byName = Object.fromEntries(entries.map((e) => [e.skillName, e]));

      expect(byName['alpha'].instructionFile).toBe(join(workDir, 'src', 'skills', 'alpha', 'SKILL.md'));
      expect(byName['beta'].instructionFile).toBe(join(workDir, 'src', 'skills', 'beta', 'SKILL.md'));
      expect(byName['beta'].resources?.references).toBe(join(workDir, 'src', 'skills', 'beta', 'references'));
    });

    it('still finds a relocated file when only one candidate exists', async () => {
      const docsDir = join(workDir, 'src', 'apps', 'demo', 'skills');
      await ensureDir(join(docsDir, 'docs'));
      await writeFile(join(docsDir, 'docs', 'greeting-guide.md'), 'guide');
      const skill = skillStub({
        name: 'greeting-helper',
        instructions: { file: './docs/greeting-guide.md' },
        baseDir: join(workDir, 'dist', 'nowhere'),
      });

      const [entry] = await collect([skill]);

      expect(entry.instructionFile).toBe(join(docsDir, 'docs', 'greeting-guide.md'));
      expect(entry.baseDir).toBe(docsDir);
    });

    it('leaves the file unresolved rather than guess between unrelated candidates', async () => {
      for (const name of ['alpha', 'beta']) {
        await ensureDir(join(workDir, 'src', name));
        await writeFile(join(workDir, 'src', name, 'SKILL.md'), `${name} body`);
      }
      const skill = skillStub({
        name: 'gamma',
        instructions: { file: './SKILL.md' },
        baseDir: join(workDir, 'dist', 'nowhere'),
      });

      const [entry] = await collect([skill]);

      expect(entry.instructionFile).toBeUndefined();
    });
  });
});
