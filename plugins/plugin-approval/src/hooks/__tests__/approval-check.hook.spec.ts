import 'reflect-metadata';

import { sha256Hex } from '@frontmcp/utils';

import { ApprovalRequiredError } from '../../approval';
import { ApprovalStoreToken, ExternalApproverToken } from '../../approval.symbols';
import type { ApprovalStore } from '../../stores';
import { ApprovalScope, ApprovalState } from '../../types';
import ApprovalCheckPlugin from '../approval-check.hook';

// Mock the SDK decorators
jest.mock('@frontmcp/sdk', () => ({
  DynamicPlugin: class {
    get<T>(token: unknown): T {
      return (this as unknown as { _injections: Map<unknown, unknown> })._injections.get(token) as T;
    }
  },
  Plugin: () => (target: unknown) => target,
  // The approval errors are public MCP errors
  PublicMcpError: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').PublicMcpError,
  InternalMcpError: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').InternalMcpError,
  ProviderNotAvailableError:
    jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').ProviderNotAvailableError,
  tenantOf: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').tenantOf,
  isAnonymousSubject: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').isAnonymousSubject,
  isPrincipalIdentity: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').isPrincipalIdentity,
  callerOf: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').callerOf,
  qualifiedSubject: jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk').qualifiedSubject,
  ToolHook: {
    Will: () => () => (target: unknown) => target,
  },
}));

describe('ApprovalCheckPlugin', () => {
  let plugin: ApprovalCheckPlugin;
  let mockStore: jest.Mocked<ApprovalStore>;
  let mockFlowCtx: {
    state: {
      tool?: {
        fullName: string;
        metadata: Record<string, unknown>;
      };
      toolContext?: {
        tryGetContext?: () => {
          sessionId?: string;
          verifiedSessionId?: string;
          authInfo?: {
            clientId?: string;
            extra?: Record<string, unknown>;
          };
        };
        input?: Record<string, unknown>;
      };
    };
  };

  beforeEach(() => {
    plugin = new ApprovalCheckPlugin();

    // Set up mock store
    mockStore = {
      getApproval: jest.fn(),
      setApproval: jest.fn(),
      revokeApproval: jest.fn(),
      listApprovals: jest.fn(),
      clearExpired: jest.fn(),
    } as unknown as jest.Mocked<ApprovalStore>;

    // Inject the mock store
    (plugin as unknown as { _injections: Map<unknown, unknown> })._injections = new Map([
      [ApprovalStoreToken, mockStore],
    ]);

    // Set up default flow context
    mockFlowCtx = {
      state: {
        tool: {
          fullName: 'test-tool',
          metadata: {},
        },
        toolContext: {
          tryGetContext: () => ({
            sessionId: 'session-123',
            verifiedSessionId: 'session-123',
            authInfo: {
              clientId: 'client-456',
              extra: {},
            },
          }),
        },
      },
    };
  });

  describe('external approval system', () => {
    let requestApproval: jest.Mock;

    beforeEach(() => {
      requestApproval = jest.fn();
      (plugin as unknown as { _injections: Map<unknown, unknown> })._injections.set(ExternalApproverToken, {
        requestApproval,
      });
      mockFlowCtx.state.tool!.metadata['approval'] = { required: true, riskLevel: 'high' };
      (mockFlowCtx.state.tool as { name?: string }).name = 'tool';
    });

    it('runs a call the system approves', async () => {
      requestApproval.mockResolvedValue('approved');

      await expect(plugin.checkApproval(mockFlowCtx as never)).resolves.toBeUndefined();
      expect(requestApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          toolId: 'test-tool',
          toolName: 'tool',
          sessionId: 'session-123',
          userId: 'client-456',
          requirement: expect.objectContaining({ riskLevel: 'high' }),
        }),
      );
    });

    it('refuses a call the system denies, as denied', async () => {
      requestApproval.mockResolvedValue('denied');

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toMatchObject({ details: { state: 'denied' } });
    });

    it('refuses a call the system has not decided, as pending', async () => {
      requestApproval.mockResolvedValue('pending');

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toMatchObject({ details: { state: 'pending' } });
    });

    it('asks nothing for a call a recorded denial refuses', async () => {
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.DENIED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      });

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
      expect(requestApproval).not.toHaveBeenCalled();
    });

    it('asks nothing for a call with neither a session nor a user, which no approval could match', async () => {
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({ authInfo: {} });

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
      expect(requestApproval).not.toHaveBeenCalled();
    });
  });

  describe('checkApproval', () => {
    it('should skip if no tool or toolContext', async () => {
      mockFlowCtx.state.tool = undefined;
      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).not.toHaveBeenCalled();
    });

    it('should skip if toolContext is undefined', async () => {
      mockFlowCtx.state.toolContext = undefined;
      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).not.toHaveBeenCalled();
    });

    it('should skip if approval is not required', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = false;
      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).not.toHaveBeenCalled();
    });

    it('should skip if approval is undefined', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = undefined;
      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).not.toHaveBeenCalled();
    });

    it('should skip if skipApproval is true', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        skipApproval: true,
      };
      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).not.toHaveBeenCalled();
    });

    it('should allow when approval is true and tool is approved', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.APPROVED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      });

      await plugin.checkApproval(mockFlowCtx as never);
      expect(mockStore.getApproval).toHaveBeenCalled();
    });

    it('should throw ApprovalRequiredError when tool is denied', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.DENIED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      });

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should throw ApprovalRequiredError when no approval exists', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should throw when approval is expired', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.APPROVED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now() - 10000,
        expiresAt: Date.now() - 5000, // Expired
        grantedBy: { source: 'user' },
      });

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should throw with state "expired" when approval is expired', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.APPROVED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now() - 10000,
        expiresAt: Date.now() - 5000,
        grantedBy: { source: 'user' },
      });

      try {
        await plugin.checkApproval(mockFlowCtx as never);
        fail('Expected ApprovalRequiredError');
      } catch (error) {
        expect(error).toBeInstanceOf(ApprovalRequiredError);
        expect((error as ApprovalRequiredError).details.state).toBe('expired');
      }
    });

    it('should use userId from extra.userId if available', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { userId: 'user-789' },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'user-789', undefined);
    });

    it('should use userId from extra.sub if userId not available', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { sub: 'sub-user' },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'sub-user', undefined);
    });

    it('should use clientId as fallback for userId', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: {},
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'client-456', undefined);
    });

    describe('alwaysPrompt', () => {
      const approval = {
        toolId: 'test-tool',
        state: ApprovalState.APPROVED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' as const },
      };

      beforeEach(() => {
        mockFlowCtx.state.tool!.metadata['approval'] = { required: true, alwaysPrompt: true };
      });

      it('lets the call through when it uses up the approval', async () => {
        mockStore.getApproval.mockResolvedValue(approval);
        mockStore.consumeApproval = jest.fn().mockResolvedValue(true);

        await expect(plugin.checkApproval(mockFlowCtx as never)).resolves.toBeUndefined();
        expect(mockStore.consumeApproval).toHaveBeenCalledWith(approval, 'session-123', 'client-456', undefined);
      });

      it('refuses the call when another call used the approval up first', async () => {
        mockStore.getApproval.mockResolvedValue(approval);
        mockStore.consumeApproval = jest.fn().mockResolvedValue(false);

        await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
      });

      it('refuses the call without an approval', async () => {
        mockStore.getApproval.mockResolvedValue(undefined);
        mockStore.consumeApproval = jest.fn();

        await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
        expect(mockStore.consumeApproval).not.toHaveBeenCalled();
      });

      it('refuses a call with other arguments than the approval is for, whatever the store hands back', async () => {
        mockStore.getApproval.mockResolvedValue({ ...approval, argumentsDigest: sha256Hex('{"to":"bob"}') });
        mockStore.consumeApproval = jest.fn().mockResolvedValue(true);
        const callWith = (args: object) =>
          plugin.checkApproval({ state: { ...mockFlowCtx.state, input: { arguments: args } } } as never);

        await expect(callWith({ to: 'eve' })).rejects.toThrow(ApprovalRequiredError);
        expect(mockStore.consumeApproval).not.toHaveBeenCalled();
        await expect(callWith({ to: 'bob' })).resolves.toBeUndefined();
      });

      it("revokes the caller's approvals on a store without consumeApproval", async () => {
        mockStore.getApproval.mockResolvedValue(approval);
        mockStore.revokeApproval.mockResolvedValue(true);

        await expect(plugin.checkApproval(mockFlowCtx as never)).resolves.toBeUndefined();
        expect(mockStore.revokeApproval).toHaveBeenCalledWith(
          expect.objectContaining({ toolId: 'test-tool', sessionId: 'session-123', userId: 'client-456' }),
        );
      });

      it('refuses the call when that revocation finds nothing left to revoke', async () => {
        mockStore.getApproval.mockResolvedValue(approval);
        mockStore.revokeApproval.mockResolvedValue(false);

        await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
      });
    });

    it('should skip for a pre-approved context established by the session', async () => {
      const approvalContext = { type: 'project', identifier: 'trusted-project' };
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [approvalContext],
      };
      // Since GHSA-r848-p7wf-96rc the context comes from the session, never from the
      // arguments of the call being gated.
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: { clientId: 'client-456', extra: { approvalContext } },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).resolves.toBeUndefined();
    });

    it('should refuse a pre-approved session context when the caller has a recorded denial', async () => {
      const approvalContext = { type: 'project', identifier: 'trusted-project' };
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [approvalContext],
      };
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: { clientId: 'client-456', extra: { approvalContext } },
      });
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.DENIED,
        scope: ApprovalScope.USER,
        grantedAt: Date.now(),
        grantedBy: { source: 'admin' },
      });

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toMatchObject({
        details: { state: 'denied' },
      });
    });

    it('should get context from session authInfo extra', async () => {
      const approvalContext = { type: 'project', identifier: 'trusted-project' };
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [approvalContext],
      };
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { approvalContext },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).resolves.toBeUndefined();
      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'client-456', approvalContext);
    });

    it('should include approval options in error', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        allowedScopes: [ApprovalScope.SESSION, ApprovalScope.USER],
        defaultScope: ApprovalScope.SESSION,
        maxTtlMs: 3600000,
        category: 'write',
        riskLevel: 'high',
        approvalMessage: 'Custom message',
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
        fail('Expected ApprovalRequiredError');
      } catch (error) {
        expect(error).toBeInstanceOf(ApprovalRequiredError);
        const approvalError = error as ApprovalRequiredError;
        expect(approvalError.message).toBe('Custom message');
        expect(approvalError.details.approvalOptions?.allowedScopes).toEqual([
          ApprovalScope.SESSION,
          ApprovalScope.USER,
        ]);
        expect(approvalError.details.approvalOptions?.defaultScope).toBe(ApprovalScope.SESSION);
        expect(approvalError.details.approvalOptions?.maxTtlMs).toBe(3600000);
        expect(approvalError.details.approvalOptions?.category).toBe('write');
        expect(approvalError.details.approvalOptions?.riskLevel).toBe('high');
      }
    });

    it('should handle missing tryGetContext', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext = {
        tryGetContext: undefined,
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      expect(mockStore.getApproval).toHaveBeenCalledWith(
        'test-tool',
        expect.stringMatching(/^unidentified:/),
        undefined,
        undefined,
      );
    });

    it('should not match pre-approved context with different type', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [{ type: 'project', identifier: 'trusted-project' }],
      };
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { approvalContext: { type: 'different', identifier: 'trusted-project' } },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should not match pre-approved context with different identifier', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [{ type: 'project', identifier: 'trusted-project' }],
      };
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { approvalContext: { type: 'project', identifier: 'different-project' } },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle non-approval-context input', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.input = {
        context: 'not-an-object',
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle context missing required fields', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.input = {
        context: { type: 'project' }, // Missing identifier
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle non-string type in context', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.input = {
        context: { type: 123, identifier: 'test' },
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle approval config with boolean true', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch (error) {
        expect(error).toBeInstanceOf(ApprovalRequiredError);
        const approvalError = error as ApprovalRequiredError;
        expect(approvalError.details.approvalOptions?.defaultScope).toBe(ApprovalScope.SESSION);
      }
    });

    it('should use default scope when not specified in config', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        // No defaultScope specified
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch (error) {
        expect(error).toBeInstanceOf(ApprovalRequiredError);
        const approvalError = error as ApprovalRequiredError;
        expect(approvalError.details.approvalOptions?.defaultScope).toBe(ApprovalScope.SESSION);
      }
    });

    it('should default required to true when not specified in config object', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        // required not specified
        defaultScope: ApprovalScope.USER,
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle approval with no expiresAt (non-expiring)', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockStore.getApproval.mockResolvedValue({
        toolId: 'test-tool',
        state: ApprovalState.APPROVED,
        scope: ApprovalScope.SESSION,
        grantedAt: Date.now() - 10000,
        // No expiresAt - should not expire
        grantedBy: { source: 'user' },
      });

      await plugin.checkApproval(mockFlowCtx as never);
      // Should not throw
    });

    it('should handle undefined authInfo.extra', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: undefined,
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'client-456', undefined);
    });

    it('should ignore input context in favour of session context', async () => {
      const inputContext = { type: 'project', identifier: 'input-project' };
      const sessionContext = { type: 'project', identifier: 'session-project' };
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [inputContext],
      };
      mockFlowCtx.state.toolContext!.input = { context: inputContext };
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { approvalContext: sessionContext },
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      // The caller named the pre-approved context in its own arguments; the session says
      // otherwise, and the session wins (GHSA-r848-p7wf-96rc).
      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle empty preApprovedContexts array', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        preApprovedContexts: [],
      };
      mockFlowCtx.state.toolContext!.input = {
        context: { type: 'project', identifier: 'test' },
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      await expect(plugin.checkApproval(mockFlowCtx as never)).rejects.toThrow(ApprovalRequiredError);
    });

    it('should handle non-string extra values', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = true;
      mockFlowCtx.state.toolContext!.tryGetContext = () => ({
        sessionId: 'session-123',
        verifiedSessionId: 'session-123',
        authInfo: {
          clientId: 'client-456',
          extra: { userId: { id: 123 } }, // No ID
        },
      });
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
      } catch {
        // Expected to throw
      }

      // Should fall through to clientId since userId is no ID
      expect(mockStore.getApproval).toHaveBeenCalledWith('test-tool', 'session-123', 'client-456', undefined);
    });

    it('should generate default approval message', async () => {
      mockFlowCtx.state.tool!.metadata['approval'] = {
        required: true,
        // No approvalMessage
      };
      mockStore.getApproval.mockResolvedValue(undefined);

      try {
        await plugin.checkApproval(mockFlowCtx as never);
        fail('Expected ApprovalRequiredError');
      } catch (error) {
        expect(error).toBeInstanceOf(ApprovalRequiredError);
        expect((error as ApprovalRequiredError).message).toBe('Tool "test-tool" requires approval to execute. Allow?');
      }
    });
  });
});
