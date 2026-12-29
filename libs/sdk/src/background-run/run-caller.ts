import { openRunCaller, sealRunCaller } from '@frontmcp/auth/schemas';

import { type FrontMcpLogger } from '../common';
import { type CallSurface } from '../common/availability/availability.utils';
import { GLOBAL_RATE_LIMIT_CHECKED } from '../common/utils/guard.utils';
import { workflowTriggerOf, type WorkflowTriggerPrincipal } from '../common/utils/principal.utils';
import { type FollowUpTemplate, type FrontMcpContext } from '../context/frontmcp-context';
import { BackgroundRunNotStartedError, BackgroundRunTooLargeError } from '../errors/background-run.errors';
import { type MrtrExchangeParams } from '../transport/mcp-20260728/mrtr';
import {
  BACKGROUND_RUN_VERSION,
  MAX_SEALED_CALLER_LENGTH,
  type BackgroundRunAddress,
  type HandedOverRun,
} from './background-run.types';

type RequestArgs = FollowUpTemplate['args'];

/** What a run takes over from the call that asked for it, as a JSON value. */
export interface RunCaller extends Pick<
  FollowUpTemplate,
  'clientInfo' | 'platformType' | 'sessionMetadata' | 'skillsOnly'
> {
  request: Pick<RequestArgs, 'originId' | 'sessionId' | 'authInfo' | 'traceContext' | 'metadata'>;
  /** The webhook, event or schedule that started the run in place of a signed-in caller. */
  trigger?: Pick<WorkflowTriggerPrincipal, 'kind' | 'name'>;
  /** Whether the request was counted against `throttle.global`. */
  isGlobalRateLimitTaken: boolean;
  call: RunCall;
}

/** What the call itself adds to its request. */
export interface RunCall {
  authInfo?: Record<string, unknown>;
  surface?: CallSurface;
  protocolVersion?: string;
  /** Whether the call was counted against the rate limits of its tool. */
  isRateLimitTaken?: boolean;
  inputs?: MrtrExchangeParams;
  /** The skills active in the caller's session, as `SkillSessionManager.exportSession` writes them. */
  activeSkills?: string;
}

/** The one text the seal is bound to, from every field of the address. */
function boundTo(address: BackgroundRunAddress): string {
  const { version, kind, runId, owner, server, scopeId, handOver, startBy } = address;
  return JSON.stringify([version, kind, runId, owner, server, scopeId, handOver, startBy]);
}

/**
 * Hands `address` over with its caller, sealed. The caller is what a background run on Node has of its request: session,
 * auth info with the access token, client info and IP address, trace, user agent and `x-frontmcp-*` headers. The request's
 * other headers, its cookies, a DPoP proof, its transport and the platform's bindings stay behind.
 *
 * @throws BackgroundRunTooLargeError when the sealed caller is over the limit
 */
export function handedOverRun(address: BackgroundRunAddress, context: FrontMcpContext, call: RunCall): HandedOverRun {
  const { args, clientInfo, platformType, sessionMetadata, skillsOnly } = context.followUpTemplate();
  const { originId, sessionId, authInfo, traceContext, metadata, unverifiedRequest } = args;
  if (unverifiedRequest) throw new BackgroundRunNotStartedError('its caller has not been verified');
  const { transport: _transport, ...callAuthInfo } = call.authInfo ?? {};
  const trigger = workflowTriggerOf(call.authInfo);
  const caller: RunCaller = {
    request: { originId, sessionId, authInfo, traceContext, metadata },
    clientInfo,
    platformType,
    sessionMetadata,
    skillsOnly,
    ...(trigger && { trigger: { kind: trigger.kind, name: trigger.name } }),
    isGlobalRateLimitTaken: context.has(GLOBAL_RATE_LIMIT_CHECKED),
    call: { ...call, authInfo: callAuthInfo },
  };
  const sealedCaller = sealRunCaller(caller, boundTo(address));
  if (sealedCaller.length > MAX_SEALED_CALLER_LENGTH) {
    throw new BackgroundRunTooLargeError(sealedCaller.length, MAX_SEALED_CALLER_LENGTH);
  }
  return { ...address, sealedCaller };
}

/** The caller of a run; undefined when it was not sealed for exactly this run, or with another secret. */
export function callerOf(run: HandedOverRun): RunCaller | undefined {
  return openRunCaller(run.sealedCaller, boundTo(run)) as RunCaller | undefined;
}

/** The caller of a run that may start now; undefined, with the reason in the log, for one this server can't start. */
export function startableCaller(run: HandedOverRun, logger: FrontMcpLogger): RunCaller | undefined {
  const { version, kind, runId, startBy } = run;
  const refuse = (reason: string) => logger.error(`A background run did not start: ${reason}`, { kind, runId });
  if (version !== BACKGROUND_RUN_VERSION) return void refuse('another version of the server handed it over');
  if (startBy <= Date.now()) return void refuse('it waited too long for its start, or its access token expired');
  return callerOf(run) ?? void refuse('its caller cannot be read; was MCP_SESSION_SECRET changed?');
}

/** When the caller's access token expires (epoch ms); undefined for a caller without one that does. */
export function tokenExpiryOf(authInfo: { expiresAt?: number } | undefined): number | undefined {
  return typeof authInfo?.expiresAt === 'number' ? authInfo.expiresAt * 1000 : undefined;
}
