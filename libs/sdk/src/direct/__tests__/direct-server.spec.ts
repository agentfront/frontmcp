/**
 * DirectMcpServerImpl tests
 */

import { FlowControl } from '../../common';
import { InternalMcpError } from '../../errors';
import type { Scope } from '../../scope/scope.instance';
import { DirectMcpServerImpl } from '../direct-server';
import type { DirectRequestMetadata } from '../direct.types';

// Mock @frontmcp/utils
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  randomUUID: jest.fn(() => 'mock-uuid-1234'),
  randomBytes: jest.fn(() => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
  bytesToHex: jest.fn(() => 'mock-hex'),
}));

// Mock DirectClientImpl for connect() tests
const mockDirectClient = { close: jest.fn().mockResolvedValue(undefined) };
const mockDirectClientCreate = jest.fn().mockResolvedValue(mockDirectClient);

jest.mock('../direct-client', () => ({
  DirectClientImpl: {
    create: (...args: unknown[]) => mockDirectClientCreate(...args),
  },
}));

/** Minimal Scope interface required by DirectMcpServerImpl */
interface MockScope {
  runFlowForOutput: jest.Mock;
  transportService: { destroy: jest.Mock };
  logger: Scope['logger'];
  emitDispose: jest.Mock;
}

describe('DirectMcpServerImpl', () => {
  // Mock Scope with type-safe partial
  const createMockScope = (): MockScope => ({
    runFlowForOutput: jest.fn(),
    transportService: {
      destroy: jest.fn().mockResolvedValue(undefined),
    },
    logger: { child: () => ({ error: jest.fn(), warn: jest.fn() }) } as unknown as Scope['logger'],
    emitDispose: jest.fn().mockResolvedValue(undefined),
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should create instance with scope', () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      expect(server).toBeDefined();
      expect(server.ready).resolves.toBeUndefined();
    });
  });

  describe('listTools', () => {
    it('should call runFlowForOutput with correct flow name', async () => {
      const mockScope = createMockScope();
      const expectedResult = { tools: [{ name: 'test-tool' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.listTools();

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          request: { method: 'tools/list', params: {} },
        }),
      );
      expect(result).toEqual(expectedResult);
    });

    it('should pass auth context to flow', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools({
        authContext: {
          token: 'test-token',
          user: { sub: 'user-123' },
          sessionId: 'session-123',
        },
      });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          ctx: expect.objectContaining({
            authInfo: expect.objectContaining({
              token: 'test-token',
              sessionId: 'session-123',
            }),
          }),
        }),
      );
    });
  });

  describe('callTool', () => {
    it('should call runFlowForOutput with tool name and args', async () => {
      const mockScope = createMockScope();
      const expectedResult = { content: [{ type: 'text', text: 'Hello' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.callTool('test-tool', { arg1: 'value1' });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:call-tool',
        expect.objectContaining({
          request: {
            method: 'tools/call',
            params: { name: 'test-tool', arguments: { arg1: 'value1' } },
          },
        }),
      );
      expect(result).toEqual(expectedResult);
    });

    it('should use empty args when not provided', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ content: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.callTool('test-tool');

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:call-tool',
        expect.objectContaining({
          request: {
            method: 'tools/call',
            params: { name: 'test-tool', arguments: {} },
          },
        }),
      );
    });
  });

  describe('listResources', () => {
    it('should call runFlowForOutput with correct flow name', async () => {
      const mockScope = createMockScope();
      const expectedResult = { resources: [{ uri: 'file://test.txt' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.listResources();

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'resources:list-resources',
        expect.objectContaining({
          request: { method: 'resources/list', params: {} },
        }),
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('listResourceTemplates', () => {
    it('should call runFlowForOutput with correct flow name', async () => {
      const mockScope = createMockScope();
      const expectedResult = { resourceTemplates: [{ uriTemplate: 'file://{path}' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.listResourceTemplates();

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'resources:list-resource-templates',
        expect.objectContaining({
          request: { method: 'resources/templates/list', params: {} },
        }),
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('readResource', () => {
    it('should call runFlowForOutput with uri', async () => {
      const mockScope = createMockScope();
      const expectedResult = { contents: [{ uri: 'file://test.txt', text: 'content' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.readResource('file://test.txt');

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'resources:read-resource',
        expect.objectContaining({
          request: { method: 'resources/read', params: { uri: 'file://test.txt' } },
        }),
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('listPrompts', () => {
    it('should call runFlowForOutput with correct flow name', async () => {
      const mockScope = createMockScope();
      const expectedResult = { prompts: [{ name: 'test-prompt' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.listPrompts();

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'prompts:list-prompts',
        expect.objectContaining({
          request: { method: 'prompts/list', params: {} },
        }),
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('getPrompt', () => {
    it('should call runFlowForOutput with prompt name and args', async () => {
      const mockScope = createMockScope();
      const expectedResult = { messages: [{ role: 'user', content: 'Hello' }] };
      mockScope.runFlowForOutput.mockResolvedValue(expectedResult);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.getPrompt('test-prompt', { arg1: 'value1' });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'prompts:get-prompt',
        expect.objectContaining({
          request: {
            method: 'prompts/get',
            params: { name: 'test-prompt', arguments: { arg1: 'value1' } },
          },
        }),
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('FlowControl handling', () => {
    it('should return output when FlowControl type is respond', async () => {
      const mockScope = createMockScope();
      const flowControl = new FlowControl('respond', { tools: [] });
      mockScope.runFlowForOutput.mockRejectedValue(flowControl);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const result = await server.listTools();

      expect(result).toEqual({ tools: [] });
    });

    it('should throw InternalMcpError when FlowControl type is fail', async () => {
      const mockScope = createMockScope();
      const flowControl = new FlowControl('fail', { error: 'Something went wrong' });
      mockScope.runFlowForOutput.mockRejectedValue(flowControl);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await expect(server.listTools()).rejects.toThrow(InternalMcpError);
      await expect(server.listTools()).rejects.toThrow('Flow ended with fail');
    });

    it('should throw InternalMcpError when FlowControl type is abort', async () => {
      const mockScope = createMockScope();
      const flowControl = new FlowControl('abort', null);
      mockScope.runFlowForOutput.mockRejectedValue(flowControl);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await expect(server.listTools()).rejects.toThrow(InternalMcpError);
    });

    it('should re-throw non-FlowControl errors', async () => {
      const mockScope = createMockScope();
      const error = new Error('Unexpected error');
      mockScope.runFlowForOutput.mockRejectedValue(error);

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await expect(server.listTools()).rejects.toThrow('Unexpected error');
    });
  });

  describe('connect', () => {
    it('should return a DirectClient', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      const client = await server.connect();

      expect(client).toBe(mockDirectClient);
      expect(mockDirectClientCreate).toHaveBeenCalledWith(mockScope, undefined);
    });

    it('should pass ConnectOptions through', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const options = { session: { id: 'user-1' }, authToken: 'jwt' };

      await server.connect(options);

      expect(mockDirectClientCreate).toHaveBeenCalledWith(mockScope, options);
    });

    it('should convert string shorthand to ConnectOptions', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.connect('user-2');

      expect(mockDirectClientCreate).toHaveBeenCalledWith(mockScope, {
        session: { id: 'user-2' },
      });
    });

    it('should throw InternalMcpError after dispose', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.dispose();

      await expect(server.connect()).rejects.toThrow(InternalMcpError);
      await expect(server.connect()).rejects.toThrow('DirectMcpServer has been disposed');
    });
  });

  describe('dispose', () => {
    it('should call transportService.destroy', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.dispose();

      expect(mockScope.transportService.destroy).toHaveBeenCalled();
    });

    it('should handle dispose when transportService is undefined', async () => {
      const mockScope = {
        runFlowForOutput: jest.fn(),
        transportService: undefined,
        emitDispose: jest.fn().mockResolvedValue(undefined),
      };
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await expect(server.dispose()).resolves.not.toThrow();
    });

    it('should not throw if destroy fails', async () => {
      const mockScope = createMockScope();
      mockScope.transportService.destroy.mockRejectedValue(new Error('Cleanup failed'));

      const consoleSpy = jest.spyOn(console, 'debug').mockImplementation();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await expect(server.dispose()).resolves.not.toThrow();

      consoleSpy.mockRestore();
    });

    it('should only dispose once', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.dispose();
      await server.dispose();

      expect(mockScope.transportService.destroy).toHaveBeenCalledTimes(1);
      expect(mockScope.emitDispose).toHaveBeenCalledTimes(1);
    });

    it("should run the scope's dispose callbacks before destroying the transport service", async () => {
      const mockScope = createMockScope();
      const order: string[] = [];
      mockScope.emitDispose.mockImplementation(async () => {
        order.push('emitDispose');
      });
      mockScope.transportService.destroy.mockImplementation(async () => {
        order.push('destroy');
      });
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.dispose();

      expect(order).toEqual(['emitDispose', 'destroy']);
    });

    it('should throw InternalMcpError when calling methods after dispose', async () => {
      const mockScope = createMockScope();
      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);

      await server.dispose();

      await expect(server.listTools()).rejects.toThrow(InternalMcpError);
      await expect(server.listTools()).rejects.toThrow('DirectMcpServer has been disposed');
    });
  });

  describe('buildAuthInfo', () => {
    it('should build auth info with default sessionId when no authContext', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools();

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          ctx: expect.objectContaining({
            authInfo: expect.objectContaining({
              sessionId: expect.stringMatching(/^direct:/),
            }),
          }),
        }),
      );
    });

    it('runs a call without authContext as an anonymous caller with the HTTP authInfo keys (#1705)', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools();
      await server.listTools();

      const [first, second] = mockScope.runFlowForOutput.mock.calls.map(
        ([, input]: [string, { ctx: { authInfo: Record<string, any> } }]) => input.ctx.authInfo,
      );
      expect(Object.keys(first).sort()).toEqual(
        ['clientId', 'expiresAt', 'extra', 'scopes', 'sessionId', 'token', 'user'].sort(),
      );
      expect(Object.keys(first['extra']).sort()).toEqual(
        ['principal', 'principalIssuer', 'sessionId', 'sessionPayload', 'user'].sort(),
      );
      expect(first).toMatchObject({
        token: '',
        scopes: ['anonymous'],
        user: { sub: expect.stringMatching(/^anon:[0-9a-f]{32}$/), name: 'Anonymous' },
        extra: { principal: { kind: 'anonymous' }, sessionId: first['sessionId'] },
      });
      expect(first['clientId']).toBe(first['user'].sub);
      expect(second['user'].sub).toBe(first['user'].sub);
    });

    it('should build auth info with user claims', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools({
        authContext: {
          user: { sub: 'user-123', email: 'test@example.com' },
        },
      });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          ctx: expect.objectContaining({
            authInfo: expect.objectContaining({
              user: expect.objectContaining({
                sub: 'user-123',
                email: 'test@example.com',
              }),
            }),
          }),
        }),
      );
    });

    it('merges extra data into the auth info extra FrontMCP sets', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools({
        authContext: {
          extra: { customField: 'customValue' },
        },
      });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          ctx: expect.objectContaining({
            authInfo: expect.objectContaining({
              extra: expect.objectContaining({ customField: 'customValue', principal: expect.anything() }),
            }),
          }),
        }),
      );
    });

    it("keeps the caller's extra.user over the user FrontMCP sets there", async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });
      const override = { sub: 'alice', customClaim: 'value' };

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      await server.listTools({ authContext: { user: { sub: 'alice' }, extra: { user: override } } });

      const authInfo = mockScope.runFlowForOutput.mock.calls[0][1].ctx.authInfo;
      expect(authInfo.extra.user).toEqual(override);
      expect(authInfo.user).toMatchObject({ sub: 'alice' });
      expect(authInfo.user).not.toHaveProperty('customClaim');
    });

    it('should pass metadata to flow context', async () => {
      const mockScope = createMockScope();
      mockScope.runFlowForOutput.mockResolvedValue({ tools: [] });

      const server = new DirectMcpServerImpl(mockScope as unknown as Scope);
      const metadata: DirectRequestMetadata & { requestId: string } = { requestId: 'req-123' };
      await server.listTools({
        metadata,
      });

      expect(mockScope.runFlowForOutput).toHaveBeenCalledWith(
        'tools:list-tools',
        expect.objectContaining({
          ctx: expect.objectContaining({
            metadata: { requestId: 'req-123' },
          }),
        }),
      );
    });
  });
});
