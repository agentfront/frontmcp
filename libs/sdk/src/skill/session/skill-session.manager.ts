// file: libs/sdk/src/skill/session/skill-session.manager.ts

import { createRequestStore, EventEmitter } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { SkillSessionError } from '../../errors';
import { sessionIdHash } from '../../logger/session-id-hash';
import type { SkillLoadResult } from '../skill-storage.interface';
import { MemorySkillSessionStore, type SkillSessionStore } from './skill-session-store.interface';
import { activeSkillsText, parseActiveSkills } from './skill-session.text';
import {
  createEmptySessionState,
  type SkillActivationResult,
  type SkillPolicyMode,
  type SkillSecurityPolicy,
  type SkillSessionEvent,
  type SkillSessionOptions,
  type SkillSessionState,
  type ToolAuthorizationResult,
} from './skill-session.types';

/**
 * Manages skill session state and tool authorization.
 *
 * Uses AsyncLocalStorage to track the active skill session per request context.
 * This ensures that tool authorization checks are isolated per MCP session.
 *
 * @example
 * ```typescript
 * const manager = new SkillSessionManager({ defaultPolicyMode: 'strict' });
 *
 * // When loading a skill
 * const result = manager.activateSkill('review-pr', skillContent, loadResult);
 *
 * // When calling a tool
 * const authResult = manager.checkToolAuthorization('github_get_pr');
 * if (!authResult.allowed) {
 *   throw new ToolNotAllowedError(authResult);
 * }
 *
 * // When done with the skill
 * manager.deactivateSkill();
 * ```
 */
export class SkillSessionManager extends EventEmitter {
  private readonly storage = createRequestStore<SkillSessionState>({ perObject: true });
  private readonly options: Required<SkillSessionOptions>;
  private readonly logger?: FrontMcpLogger;
  private store?: SkillSessionStore;
  /** What a request changed in its session and the store has not confirmed yet, by the state of the request. */
  private readonly storing = new WeakMap<SkillSessionState, Promise<void>>();

  constructor(options?: SkillSessionOptions, logger?: FrontMcpLogger, store?: SkillSessionStore) {
    super();
    this.options = {
      defaultPolicyMode: options?.defaultPolicyMode ?? 'permissive',
      requireExplicitActivation: options?.requireExplicitActivation ?? false,
      trackToolUsage: options?.trackToolUsage ?? true,
      maxToolCallsPerSession: options?.maxToolCallsPerSession ?? 0,
      maxSessionDuration: options?.maxSessionDuration ?? 0,
    };
    this.logger = logger;
    this.store = store;
  }

  /**
   * Run a function within a skill session context.
   * The session state will be available via getActiveSession() within the callback.
   * Resolves once the store holds what the function changed, and rejects when it cannot.
   */
  async runWithSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const state = (await this.store?.get(sessionId)) ?? createEmptySessionState(sessionId, this.options);
    return this.storage.run(state, async () => {
      const result = await fn();
      await this.storing.get(state);
      return result;
    });
  }

  /** The active skills of a session as text, for another process that runs a call of it; empty when there is none. */
  async exportSession(sessionId: string): Promise<string> {
    const state = await this.store?.get(sessionId);
    return state ? activeSkillsText(state) : '';
  }

  /**
   * Hold the tool calls of a session to the active skills that another process exported, for one call it runs here. They
   * are kept in this process: what the session has active by now is neither read nor changed.
   */
  async importSession(sessionId: string, activeSkills: string): Promise<void> {
    const state = parseActiveSkills(sessionId, activeSkills);
    this.store = new MemorySkillSessionStore();
    await this.store.save({ ...state, sessionId });
  }

  /** Whether skills can be activated for `sessionId`: its skill session is kept already, or the store has room. */
  async hasRoomFor(sessionId: string): Promise<boolean> {
    return (await this.store?.hasRoomFor?.(sessionId)) ?? true;
  }

  /**
   * Forgets the manager's async store. Its scope calls this when it is disposed.
   * @internal
   */
  close(): void {
    this.storage.unregister();
  }

  /** Forget the skill session of an MCP session that ended. */
  async endSession(sessionId: string): Promise<void> {
    await this.store?.delete(sessionId);
  }

  /**
   * Get the current session state.
   * Returns undefined if not running within a session context.
   */
  getActiveSession(): SkillSessionState | undefined {
    return this.storage.getStore();
  }

  /**
   * Check if there's an active skill in the current session.
   */
  hasActiveSkill(): boolean {
    const session = this.getActiveSession();
    if (!session) return false;
    return session.activeSkills.size > 0;
  }

  /**
   * Get the number of active skills in the current session.
   */
  getActiveSkillCount(): number {
    const session = this.getActiveSession();
    return session?.activeSkills.size ?? 0;
  }

  /**
   * Get IDs of all active skills in the current session.
   */
  getActiveSkillIds(): string[] {
    const session = this.getActiveSession();
    if (!session) return [];
    return Array.from(session.activeSkills.keys());
  }

  /**
   * Get names of all active skills in the current session.
   */
  getActiveSkillNames(): string[] {
    const session = this.getActiveSession();
    if (!session) return [];
    return Array.from(session.activeSkills.values()).map((s) => s.name);
  }

  /**
   * Activate a skill in the current session.
   * This adds the skill to the active skills and expands the tool allowlist.
   * Multiple skills can be active simultaneously, with their tool allowlists combined.
   *
   * @param skillId - The skill identifier
   * @param skillContent - The loaded skill content
   * @param loadResult - The skill load result with tool availability info
   * @param policy - Optional security policy override
   * @returns Activation result with session state and tool availability
   */
  activateSkill(
    skillId: string,
    skillContent: SkillContent,
    loadResult: SkillLoadResult,
    policy?: SkillSecurityPolicy,
  ): SkillActivationResult {
    const session = this.getActiveSession();
    if (!session) {
      throw new SkillSessionError('activate', 'not running within a session context');
    }

    const toolNames = skillContent.tools.map((t) => t.name);
    // Extract required tools - tools marked with required: true in skill metadata
    const requiredToolNames = skillContent.tools.filter((t) => t.required === true).map((t) => t.name);

    const now = Date.now();

    this.change(session, (state) => {
      // Add to active skills (replaces if same skillId already active)
      state.activeSkills.set(skillId, {
        id: skillId,
        name: skillContent.name,
        allowedTools: new Set(toolNames),
        requiredTools: new Set(requiredToolNames),
        activatedAt: now,
      });

      // Update "most recent" skill pointers
      state.activeSkillId = skillId;
      state.activeSkillName = skillContent.name;

      // Rebuild combined allowedTools and requiredTools from all active skills
      this.rebuildCombinedToolSets(state);

      // Update policy mode (use provided or keep existing if skills already active)
      if (policy?.policyMode) {
        state.policyMode = policy.policyMode;
      } else if (state.activeSkills.size === 1) {
        // First skill activation - set policy from options
        state.policyMode = this.options.defaultPolicyMode;
      }

      if (policy?.strictAllowlist) state.strictAllowlist = true;

      // Set startedAt for first skill activation
      if (state.startedAt === 0) {
        state.startedAt = now;
      }
    });

    // Emit activation event
    this.emitSessionEvent({
      type: 'activated',
      sessionId: session.sessionId,
      skillId,
      timestamp: now,
      data: {
        allowedTools: toolNames,
        totalAllowedTools: Array.from(session.allowedTools),
        activeSkillCount: session.activeSkills.size,
        policyMode: session.policyMode,
      },
    });

    this.logger?.debug(`Skill session activated: ${skillId}`, {
      sessionIdHash: sessionIdHash(session.sessionId),
      skillToolsAdded: toolNames,
      totalAllowedTools: session.allowedTools.size,
      activeSkillCount: session.activeSkills.size,
      policyMode: session.policyMode,
    });

    return {
      session,
      availableTools: loadResult.availableTools,
      missingTools: loadResult.missingTools,
      isComplete: loadResult.isComplete,
      warning: loadResult.warning,
    };
  }

  /**
   * Rebuild the combined allowedTools and requiredTools sets from all active skills.
   */
  private rebuildCombinedToolSets(session: SkillSessionState): void {
    session.allowedTools.clear();
    session.requiredTools.clear();

    for (const skill of session.activeSkills.values()) {
      for (const tool of skill.allowedTools) {
        session.allowedTools.add(tool);
      }
      for (const tool of skill.requiredTools) {
        session.requiredTools.add(tool);
      }
    }
  }

  /**
   * Deactivate a skill or all skills in the current session.
   *
   * @param skillId - Optional skill ID to deactivate. If not provided, deactivates all skills.
   */
  deactivateSkill(skillId?: string): void {
    const session = this.getActiveSession();
    if (!session || session.activeSkills.size === 0) {
      return;
    }

    const now = Date.now();
    const duration = session.startedAt > 0 ? now - session.startedAt : 0;

    if (skillId) {
      // Deactivate specific skill
      const skill = session.activeSkills.get(skillId);
      if (!skill) {
        return; // Skill not active, nothing to do
      }

      this.change(session, (state) => this.removeSkill(state, skillId));

      // Emit deactivation event for this skill
      this.emitSessionEvent({
        type: 'deactivated',
        sessionId: session.sessionId,
        skillId,
        timestamp: now,
        data: {
          skillName: skill.name,
          remainingSkills: session.activeSkills.size,
        },
      });

      this.logger?.debug(`Skill deactivated: ${skillId}`, {
        sessionIdHash: sessionIdHash(session.sessionId),
        remainingSkills: session.activeSkills.size,
      });
    } else {
      // Deactivate all skills
      const skillIds = Array.from(session.activeSkills.keys());

      // Emit deactivation events for each skill
      for (const [id, skill] of session.activeSkills) {
        this.emitSessionEvent({
          type: 'deactivated',
          sessionId: session.sessionId,
          skillId: id,
          timestamp: now,
          data: {
            skillName: skill.name,
            duration,
            toolCallCount: session.toolCallCount,
          },
        });
      }

      this.logger?.debug(`All skills deactivated`, {
        sessionIdHash: sessionIdHash(session.sessionId),
        deactivatedSkills: skillIds,
        duration,
        toolCallCount: session.toolCallCount,
      });

      this.change(session, (state) => this.clearSessionState(state));
    }
  }

  /** Take one skill out of a session: the tools and the most recent skill are those of the skills that remain. */
  private removeSkill(session: SkillSessionState, skillId: string): void {
    session.activeSkills.delete(skillId);
    if (session.activeSkills.size === 0) {
      this.clearSessionState(session);
      return;
    }
    this.rebuildCombinedToolSets(session);
    const [mostRecent] = [...session.activeSkills.values()].sort((a, b) => b.activatedAt - a.activatedAt);
    session.activeSkillId = mostRecent.id;
    session.activeSkillName = mostRecent.name;
  }

  /**
   * Clear all session state (called when no skills remain active).
   */
  private clearSessionState(session: SkillSessionState): void {
    session.activeSkillId = null;
    session.activeSkillName = null;
    session.activeSkills.clear();
    session.allowedTools.clear();
    session.requiredTools.clear();
    session.startedAt = 0;
    session.approvedTools.clear();
    session.deniedTools.clear();
    session.toolCallCount = 0;
    delete session.strictAllowlist;
  }

  /**
   * Check if a tool is authorized in the current session.
   * Returns detailed authorization result including reason.
   *
   * @param toolName - The name of the tool to check
   * @returns Authorization result
   */
  checkToolAuthorization(toolName: string): ToolAuthorizationResult {
    const session = this.getActiveSession();

    if (!session || session.activeSkills.size === 0) {
      return this.withoutActiveSkill(toolName);
    }

    // Get all active skill info for inclusion in results
    const activeSkillIds = Array.from(session.activeSkills.keys());
    const activeSkillNames = Array.from(session.activeSkills.values()).map((s) => s.name);

    // Helper to build common result fields
    const baseResult = {
      skillId: session.activeSkillId ?? undefined,
      skillName: session.activeSkillName ?? undefined,
      activeSkillIds,
      activeSkillNames,
      toolName,
    };

    // Check rate limiting
    if (this.options.maxToolCallsPerSession > 0 && session.toolCallCount >= this.options.maxToolCallsPerSession) {
      return {
        allowed: false,
        reason: 'rate_limited',
        ...baseResult,
        context: {
          limit: this.options.maxToolCallsPerSession,
          count: session.toolCallCount,
        },
      };
    }

    // Check session duration
    if (this.options.maxSessionDuration > 0) {
      const elapsed = Date.now() - session.startedAt;
      if (elapsed > this.options.maxSessionDuration) {
        this.deactivateSkill();
        return this.withoutActiveSkill(toolName, 'Session expired');
      }
    }

    // Check if tool was explicitly denied
    if (session.deniedTools.has(toolName)) {
      return {
        allowed: false,
        reason: 'denied',
        ...baseResult,
      };
    }

    // Check if tool is in the allowlist (combined from all active skills)
    if (session.allowedTools.has(toolName)) {
      return {
        allowed: true,
        reason: 'skill_allowlist',
        ...baseResult,
      };
    }

    if (session.strictAllowlist) {
      return { allowed: false, reason: 'not_in_allowlist', ...baseResult };
    }

    // Check if tool was dynamically approved
    if (session.approvedTools.has(toolName)) {
      return {
        allowed: true,
        reason: 'dynamically_approved',
        ...baseResult,
      };
    }

    // Tool not in allowlist - behavior depends on policy mode
    switch (session.policyMode) {
      case 'strict':
        return {
          allowed: false,
          reason: 'not_in_allowlist',
          ...baseResult,
        };

      case 'approval':
        return {
          allowed: false,
          reason: 'not_in_allowlist',
          requiresApproval: true,
          ...baseResult,
        };

      case 'permissive':
      default:
        // Log warning but allow
        this.logger?.warn(`Tool '${toolName}' not in skill allowlist but allowed (permissive mode)`, {
          sessionIdHash: sessionIdHash(session.sessionId),
          activeSkillIds,
        });
        return {
          allowed: true,
          reason: 'not_in_allowlist',
          ...baseResult,
          context: { warning: 'Tool not in allowlist but allowed in permissive mode' },
        };
    }
  }

  /** The answer for a tool call made while no skill is active: refused when `requireExplicitActivation` is set. */
  private withoutActiveSkill(toolName: string, message?: string): ToolAuthorizationResult {
    if (this.options.requireExplicitActivation) {
      return {
        allowed: false,
        reason: 'no_active_skill',
        toolName,
        context: { message: 'Skill must be explicitly activated' },
      };
    }
    return { allowed: true, reason: 'no_active_skill', toolName, ...(message && { context: { message } }) };
  }

  /**
   * Check if a tool is allowed without checking policy mode.
   * Simpler check for quick validation.
   */
  isToolAllowed(toolName: string): boolean {
    return this.checkToolAuthorization(toolName).allowed;
  }

  /** Whether `toolName` was denied for the current session (`denyToolForSession`). */
  isToolDenied(toolName: string): boolean {
    return this.getActiveSession()?.deniedTools.has(toolName) ?? false;
  }

  /**
   * Get the list of tools allowed by the current skill.
   */
  getToolAllowlist(): string[] {
    const session = this.getActiveSession();
    if (!session) return [];
    return Array.from(session.allowedTools);
  }

  /**
   * Dynamically approve a tool for the current session.
   * Used when policyMode is 'approval' and user approves a tool.
   */
  approveToolForSession(toolName: string): void {
    const session = this.getActiveSession();
    if (!session || !session.activeSkillId) {
      throw new SkillSessionError('approve tool', 'no active skill session');
    }

    this.change(session, (state) => {
      if (!state.activeSkillId) return;
      state.approvedTools.add(toolName);
      state.deniedTools.delete(toolName);
    });

    this.emitSessionEvent({
      type: 'tool_approved',
      sessionId: session.sessionId,
      skillId: session.activeSkillId,
      toolName,
      timestamp: Date.now(),
    });

    this.logger?.info(`Tool dynamically approved: ${toolName}`, {
      sessionIdHash: sessionIdHash(session.sessionId),
      skillId: session.activeSkillId,
    });
  }

  /**
   * Deny a tool for the current session.
   */
  denyToolForSession(toolName: string): void {
    const session = this.getActiveSession();
    if (!session || !session.activeSkillId) {
      throw new SkillSessionError('deny tool', 'no active skill session');
    }

    this.change(session, (state) => {
      if (!state.activeSkillId) return;
      state.deniedTools.add(toolName);
      state.approvedTools.delete(toolName);
    });

    this.emitSessionEvent({
      type: 'tool_denied',
      sessionId: session.sessionId,
      skillId: session.activeSkillId,
      toolName,
      timestamp: Date.now(),
    });

    this.logger?.info(`Tool denied: ${toolName}`, {
      sessionIdHash: sessionIdHash(session.sessionId),
      skillId: session.activeSkillId,
    });
  }

  /**
   * Record a tool call in the session.
   * Updates the tool call count for rate limiting.
   */
  recordToolCall(toolName: string): void {
    const session = this.getActiveSession();
    if (!session || !session.activeSkillId) return;

    session.toolCallCount++;

    if (this.options.trackToolUsage) {
      this.emitSessionEvent({
        type: 'tool_called',
        sessionId: session.sessionId,
        skillId: session.activeSkillId,
        toolName,
        timestamp: Date.now(),
        data: { callNumber: session.toolCallCount },
      });
    }

    this.store?.update(session.sessionId, { toolCallCount: session.toolCallCount }).catch((error: unknown) => {
      this.logStoreFailure(session, error);
    });
  }

  /**
   * Get the current policy mode.
   */
  getPolicyMode(): string {
    const session = this.getActiveSession();
    return session?.policyMode ?? this.options.defaultPolicyMode;
  }

  /**
   * Set the policy mode for the current session.
   * Only applies if there's an active skill.
   */
  setPolicyMode(mode: SkillPolicyMode): void {
    const session = this.getActiveSession();
    if (!session || !session.activeSkillId) {
      throw new SkillSessionError('set policy mode', 'no active skill session');
    }

    this.change(session, (state) => {
      if (!state.activeSkillId) return;
      state.policyMode = mode;
    });

    this.logger?.debug(`Skill session policy mode changed to: ${mode}`, {
      sessionIdHash: sessionIdHash(session.sessionId),
      skillId: session.activeSkillId,
    });
  }

  /**
   * Emit a session event.
   */
  private emitSessionEvent(event: SkillSessionEvent): void {
    this.emit('sessionEvent', event);
    this.emit(event.type, event);
  }

  /** Make a change to the state of the running request, and to the session as the store keeps it. */
  private change(session: SkillSessionState, apply: (state: SkillSessionState) => void): void {
    apply(session);
    const { store } = this;
    if (!store) return;
    const storing = (this.storing.get(session) ?? Promise.resolve()).then(() => store.change(session.sessionId, apply));
    storing.catch((error: unknown) => this.logStoreFailure(session, error));
    this.storing.set(session, storing);
  }

  private logStoreFailure(session: SkillSessionState, error: unknown): void {
    this.logger?.error('Failed to persist skill session', { error, sessionIdHash: sessionIdHash(session.sessionId) });
  }
}
