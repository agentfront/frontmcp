import { bindOrchestrationAccessor, type OrchestratedUser } from '../auth/orchestration-accessor';
import { GLOBAL_RATE_LIMIT_CHECKED } from '../common/utils/guard.utils';
import { WorkflowTriggerPrincipal } from '../common/utils/principal.utils';
import { FrontMcpContext } from '../context';
import { type Scope } from '../scope';
import { type RunCaller } from './run-caller';

/** `authInfo` as the request had it: a JSON value has its `resource` as a text. */
function withResourceUrl<Info extends object>(authInfo: Info): Info {
  const { resource } = authInfo as { resource?: unknown };
  return typeof resource === 'string' ? { ...authInfo, resource: new URL(resource) } : authInfo;
}

/** `authInfo` in place of the copy that was kept of it: a trigger is known by its class, which no copy has. */
function restored<Info extends object>(authInfo: Info, { trigger }: RunCaller): Info {
  if (!trigger) return withResourceUrl(authInfo);
  return new WorkflowTriggerPrincipal(trigger.kind, trigger.name).toAuthInfo() as Info;
}

/** The auth info the run's call gets. */
export function callAuthInfoOf(caller: RunCaller): Record<string, unknown> {
  return restored(caller.call.authInfo ?? {}, caller);
}

/** The request context of a run that goes on in another place than its call: the caller's, with this server's settings. */
export async function contextOfRun(scope: Scope, caller: RunCaller, platformEnv: unknown): Promise<FrontMcpContext> {
  const { request, clientInfo, platformType, sessionMetadata, skillsOnly } = caller;
  const authInfo = restored(request.authInfo ?? {}, caller);
  const context = FrontMcpContext.fromFollowUpTemplate({
    args: { ...request, authInfo, scopeId: scope.id, config: scope.metadata.fetch, platformEnv },
    contextTokens: new Map(),
    clientInfo,
    platformType,
    sessionMetadata,
    skillsOnly,
  });
  if (caller.isGlobalRateLimitTaken) context.set(GLOBAL_RATE_LIMIT_CHECKED, true);
  await bindOrchestrationAccessor(scope, context, authInfo.token, (authInfo.user ?? {}) as OrchestratedUser, (error) =>
    scope.logger.warn(`A background run could not read the caller's linked providers: ${String(error)}`),
  );
  return context;
}

/**
 * Holds the tool calls of the run in `context` to the skills that were active in its session when it was asked for, or
 * to none; false, with the reason in the log, when this server can't tell them.
 */
export async function holdToActiveSkills(
  { skillSession, logger }: Scope,
  context: FrontMcpContext,
  activeSkills = '',
): Promise<boolean> {
  const sessionId = context.verifiedSessionId;
  if (activeSkills && !(skillSession && sessionId)) return false;
  try {
    if (sessionId) await skillSession?.importSession(sessionId, activeSkills);
    return true;
  } catch (error) {
    logger.error(`The skills active in the session of a background run cannot be read: ${String(error)}`);
    return false;
  }
}
