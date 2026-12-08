/**
 * Skill Tool Guard Hook Tests
 *
 * Tests for the createSkillToolGuardHook function that enforces tool allowlists
 * during skill-based tool execution. These tests cover Issue #1: Tool authorization
 * fullName vs base name mismatch.
 *
 * The hook needs to correctly extract the base tool name from qualified names
 * (e.g., "my-app.tool-name" -> "tool-name") because allowlists are built from
 * unqualified tool names.
 */

import type { SkillContent } from '../../common/interfaces';
import { ToolApprovalRequiredError, ToolNotAllowedError } from '../errors/tool-not-allowed.error';
import { createSkillToolGuardHook, type SkillToolHookContext } from '../hooks/skill-tool.hook';
import { MemorySkillSessionStore } from '../session/skill-session-store.interface';
import { SkillSessionManager } from '../session/skill-session.manager';
import type { SkillLoadResult } from '../skill-storage.interface';

describe('SkillToolGuardHook', () => {
  let sessionManager: SkillSessionManager;
  let store: MemorySkillSessionStore;

  const mockSkillContent: SkillContent = {
    id: 'test-skill',
    name: 'Test Skill',
    description: 'A test skill',
    instructions: 'Do something',
    tools: [
      { name: 'allowed_tool', purpose: 'Purpose A' },
      { name: 'another_allowed', purpose: 'Purpose B' },
    ],
  };

  const mockLoadResult: SkillLoadResult = {
    skill: mockSkillContent,
    availableTools: ['allowed_tool', 'another_allowed'],
    missingTools: [],
    isComplete: true,
  };

  beforeEach(() => {
    store = new MemorySkillSessionStore();
    sessionManager = new SkillSessionManager({ defaultPolicyMode: 'strict' }, undefined, store);
  });

  describe("the caller's verified MCP session", () => {
    let callerSessionId: string | undefined;
    const callOf = (toolName: string): SkillToolHookContext => ({ state: { tool: { metadata: { name: toolName } } } });
    const guard = () => new (createSkillToolGuardHook(sessionManager, { verifiedSessionId: () => callerSessionId }))();

    beforeEach(async () => {
      callerSessionId = undefined;
      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);
      });
    });

    it('checks a later tool call against the skill its session activated', async () => {
      callerSessionId = 'session-1';

      await expect(guard().checkSkillToolAuthorization(callOf('allowed_tool'))).resolves.toBeUndefined();
      await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).rejects.toBeInstanceOf(
        ToolNotAllowedError,
      );
    });

    it("checks the caller's session, not another skill session the call runs inside", async () => {
      callerSessionId = 'session-1';

      await sessionManager.runWithSession('session-2', async () => {
        await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).rejects.toBeInstanceOf(
          ToolNotAllowedError,
        );
      });
    });

    it('leaves the tool calls of another session, or of none, unchecked', async () => {
      callerSessionId = 'session-2';
      await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).resolves.toBeUndefined();

      callerSessionId = undefined;
      await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).resolves.toBeUndefined();
    });

    it('keeps checking a session when the store is full, and has no room for another', async () => {
      store = new MemorySkillSessionStore(1);
      sessionManager = new SkillSessionManager({ defaultPolicyMode: 'strict' }, undefined, store);
      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);
      });
      callerSessionId = 'session-1';

      expect(await sessionManager.hasRoomFor('session-2')).toBe(false);
      await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).rejects.toBeInstanceOf(
        ToolNotAllowedError,
      );
    });

    it('forgets the skill once the session ends', async () => {
      callerSessionId = 'session-1';

      await sessionManager.endSession('session-1');

      await expect(guard().checkSkillToolAuthorization(callOf('unlisted_tool'))).resolves.toBeUndefined();
    });
  });

  describe('tool name extraction', () => {
    it('should extract base name from qualified tool name', async () => {
      // The hook should extract "allowed_tool" from "my-app.allowed_tool"
      // because allowlists are built from unqualified names
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Create a context with qualified fullName
        const ctx = {
          state: {
            tool: { metadata: { name: 'allowed_tool' }, fullName: 'my-app.allowed_tool' },
            input: { name: 'allowed_tool' },
          },
        };

        // Should not throw - tool is in allowlist
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('should handle unqualified tool names', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Context with unqualified name (no colon)
        const ctx = {
          state: {
            tool: { metadata: { name: 'allowed_tool' } },
            input: { name: 'allowed_tool' },
          },
        };

        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('should prefer metadata.name over fullName', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Context where metadata.name is the correct name, fullName has different qualified name
        const ctx = {
          state: {
            tool: { metadata: { name: 'allowed_tool' }, fullName: 'different-app.some_other_tool' },
            input: { name: 'wrong_name' },
          },
        };

        // Should use metadata.name which is 'allowed_tool'
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('checks the id a tool is called by, not a display name that another tool on the allowlist has', async () => {
      const hook = new (createSkillToolGuardHook(sessionManager, {}))();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const resolvedTool = { name: 'drop_tables', metadata: { id: 'drop_tables', name: 'allowed_tool' } };
        await expect(
          hook.checkSkillToolAuthorization({ state: { tool: resolvedTool, input: { name: 'drop_tables' } } }),
        ).rejects.toBeInstanceOf(ToolNotAllowedError);

        const listedById = { name: 'allowed_tool', metadata: { id: 'allowed_tool', name: 'Allowed Tool' } };
        await expect(hook.checkSkillToolAuthorization({ state: { tool: listedById } })).resolves.toBeUndefined();
      });
    });

    it('should fall back to input.name when metadata.name missing', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Context without metadata.name
        const ctx = {
          state: {
            tool: { metadata: {}, fullName: 'my-app.wrong_tool' },
            input: { name: 'allowed_tool' },
          },
        } as SkillToolHookContext;

        // Should fall back to input.name which is 'allowed_tool'
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it("takes an ESM or remote tool's own name from its annotations", async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // `esm.allowed_tool` is the package's `allowed_tool`, served under the `esm` namespace
        const ctx = {
          state: {
            tool: {
              name: 'esm.allowed_tool',
              metadata: { name: 'esm.allowed_tool', annotations: { 'frontmcp:esmTool': 'allowed_tool' } },
              fullName: 'esm-app.esm.allowed_tool',
            },
          },
        } as SkillToolHookContext;

        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('blocks a call by the qualified name when the session denied the bare name', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();
      const esmSkill: SkillContent = { ...mockSkillContent, tools: [{ name: 'esm.allowed_tool', purpose: 'A' }] };

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', esmSkill, {
          ...mockLoadResult,
          availableTools: ['esm.allowed_tool'],
        });
        sessionManager.denyToolForSession('allowed_tool');

        const ctx = {
          state: {
            tool: {
              name: 'esm.allowed_tool',
              metadata: { name: 'esm.allowed_tool', annotations: { 'frontmcp:esmTool': 'allowed_tool' } },
              fullName: 'esm-app.esm.allowed_tool',
            },
          },
        } as SkillToolHookContext;

        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolNotAllowedError);
      });
    });

    it('never cuts a dotted tool name at an arbitrary dot', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // `admin.allowed_tool` is a local tool's own name, not the allowlisted `allowed_tool`
        const ctx = {
          state: {
            tool: {
              name: 'admin.allowed_tool',
              metadata: { name: 'admin.allowed_tool' },
              fullName: 'ops.admin.allowed_tool',
            },
          },
        } as SkillToolHookContext;

        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolNotAllowedError);
      });
    });

    it('should use fullName as fallback when no other name available', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Context where only fullName is available
        const ctx = {
          state: {
            tool: { fullName: 'my-app.allowed_tool' },
          },
        } as SkillToolHookContext;

        // Should extract base name from fullName
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });
  });

  describe('strictAllowlist', () => {
    it('refuses a tool outside the allowlist in permissive mode, and an approval does not let it through', async () => {
      const permissive = new SkillSessionManager({ defaultPolicyMode: 'permissive' }, undefined, store);
      const guard = new (createSkillToolGuardHook(permissive, { verifiedSessionId: () => 'session-strict' }))();
      const call = (name: string) => ({ state: { tool: { metadata: { name } } } });

      await permissive.runWithSession('session-strict', async () => {
        permissive.activateSkill('test-skill', mockSkillContent, mockLoadResult, {
          policyMode: 'permissive',
          strictAllowlist: true,
        });
        permissive.approveToolForSession('unlisted_tool');
      });

      await expect(guard.checkSkillToolAuthorization(call('unlisted_tool'))).rejects.toBeInstanceOf(
        ToolNotAllowedError,
      );
      await expect(guard.checkSkillToolAuthorization(call('allowed_tool'))).resolves.toBeUndefined();
    });
  });

  describe('requireExplicitActivation', () => {
    it('refuses a tool call in a session that has no active skill', async () => {
      const requiring = new SkillSessionManager({ requireExplicitActivation: true }, undefined, store);
      const guard = new (createSkillToolGuardHook(requiring, { verifiedSessionId: () => 'session-new' }))();
      const call = { state: { tool: { metadata: { name: 'allowed_tool' } } } };

      await expect(guard.checkSkillToolAuthorization(call)).rejects.toBeInstanceOf(ToolNotAllowedError);

      await requiring.runWithSession('session-new', async () => {
        requiring.activateSkill('test-skill', mockSkillContent, mockLoadResult);
      });
      await expect(guard.checkSkillToolAuthorization(call)).resolves.toBeUndefined();
    });

    it('still allows a call with no active skill when activation is not required', async () => {
      const guard = new (createSkillToolGuardHook(sessionManager, { verifiedSessionId: () => 'session-new' }))();

      await expect(
        guard.checkSkillToolAuthorization({ state: { tool: { metadata: { name: 'any_tool' } } } }),
      ).resolves.toBeUndefined();
    });
  });

  describe('authorization flow', () => {
    it('should skip when no tool name in context', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Context with no tool name at all
        const ctx = {
          state: {},
        };

        // Should skip silently when no tool name
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('should skip when no active session', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      // Not in a session context
      const ctx = {
        state: {
          tool: { metadata: { name: 'some_tool' } },
        },
      };

      // Should skip when no session
      await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
    });

    it('should skip when no active skill', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        // Session exists but no skill activated
        const ctx = {
          state: {
            tool: { metadata: { name: 'some_tool' } },
          },
        };

        // Should skip when no active skill
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });

    it('should check authorization using base name', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        // Tool not in allowlist
        const ctx = {
          state: {
            tool: { metadata: { name: 'unauthorized_tool' }, fullName: 'my-app.unauthorized_tool' },
          },
        };

        // Should throw ToolNotAllowedError in strict mode
        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolNotAllowedError);
      });
    });
  });

  describe('policy modes', () => {
    it('should block unapproved tools in strict mode', async () => {
      // Already using strict mode from beforeEach
      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'unknown_tool' } },
          },
        };

        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolNotAllowedError);
      });
    });

    it('should request approval in approval mode', async () => {
      sessionManager = new SkillSessionManager({ defaultPolicyMode: 'approval' }, undefined, store);

      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'unknown_tool' } },
          },
        };

        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolApprovalRequiredError);
      });
    });

    it('should allow with warning in permissive mode', async () => {
      sessionManager = new SkillSessionManager({ defaultPolicyMode: 'permissive' }, undefined, store);

      const HookClass = createSkillToolGuardHook(sessionManager, {});
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'unknown_tool' } },
          },
        };

        // Should not throw in permissive mode
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();
      });
    });
  });

  describe('approval callback', () => {
    it('should invoke onApprovalRequired callback in approval mode', async () => {
      sessionManager = new SkillSessionManager({ defaultPolicyMode: 'approval' }, undefined, store);

      const onApprovalRequired = jest.fn().mockResolvedValue(true);
      const HookClass = createSkillToolGuardHook(sessionManager, { onApprovalRequired });
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'unknown_tool' } },
          },
        };

        // Should invoke callback and allow after approval
        await expect(hook.checkSkillToolAuthorization(ctx)).resolves.not.toThrow();

        expect(onApprovalRequired).toHaveBeenCalledWith('unknown_tool', 'test-skill');
      });
    });

    it('should deny when approval callback returns false', async () => {
      sessionManager = new SkillSessionManager({ defaultPolicyMode: 'approval' }, undefined, store);

      const onApprovalRequired = jest.fn().mockResolvedValue(false);
      const HookClass = createSkillToolGuardHook(sessionManager, { onApprovalRequired });
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'unknown_tool' } },
          },
        };

        // Should throw after denial
        await expect(hook.checkSkillToolAuthorization(ctx)).rejects.toThrow(ToolApprovalRequiredError);
      });
    });
  });

  describe('tool call tracking', () => {
    it('should track tool calls when enabled', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, { trackToolCalls: true });
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'allowed_tool' } },
          },
        };

        await hook.checkSkillToolAuthorization(ctx);

        const session = sessionManager.getActiveSession();
        expect(session?.toolCallCount).toBe(1);
      });
    });

    it('should not track tool calls when disabled', async () => {
      const HookClass = createSkillToolGuardHook(sessionManager, { trackToolCalls: false });
      const hook = new HookClass();

      await sessionManager.runWithSession('session-1', async () => {
        sessionManager.activateSkill('test-skill', mockSkillContent, mockLoadResult);

        const ctx = {
          state: {
            tool: { metadata: { name: 'allowed_tool' } },
          },
        };

        await hook.checkSkillToolAuthorization(ctx);

        const session = sessionManager.getActiveSession();
        // Tool call not recorded when tracking is disabled
        expect(session?.toolCallCount).toBe(0);
      });
    });
  });
});
