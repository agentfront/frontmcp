/**
 * The tools/call gate (#1704, D3): a client's call to a tool it cannot call is a protocol error (`-32602`), answered
 * before any flow (and so any app's hook) runs.
 *
 * A tool the client cannot call is one it is never listed: an unknown name, an `internal` tool, one `availableWhen`
 * keeps from this environment or surface, a tool for the MCP Apps page only on a client that renders no page, a tool that
 * is not for pages when a page calls it, any tool in skills-only mode, and one whose `authorities` refuse the caller with nothing the caller can do about it. They
 * all get the answer an unknown tool gets, so a hidden tool's existence does not leak. A call to a tool the session
 * was listed before and that is gone now is left to the flow, which answers `STALE_TOOL_LIST` (an `isError` result
 * whose remedy is to list the tools again).
 *
 * @module tool/tool-call-gate
 */

import { resolveRequiredScopes, type AuthoritiesMetadata } from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';
import { escapeControlCharacters } from '@frontmcp/utils';

import { findPersonTool } from '../app/person-entries.utils';
import { loadRemoteAppCapabilities } from '../app/remote-capabilities.utils';
import { argumentsAsParsed } from '../builtin/authorities/authorities-input';
import { type ScopeEntry, type ToolEntry } from '../common';
import { callSurfaceOf, isOfferedOnSurface } from '../common/availability';
import { resolveToolVisibility } from '../common/metadata/tool.metadata';
import { lookupTool } from '../common/utils/tool-lookup.utils';
import { type FrontMcpContext } from '../context';
import { FrontMcpContextStorage } from '../context/frontmcp-context-storage';
import { startsOwnRequest } from '../context/metadata.utils';
import { ToolNotFoundError } from '../errors';
import { requestTextForLog } from '../logger/request-text';
import { type Scope } from '../scope';
import { isSkillsOnlyRequest } from '../skill/skill-mode.utils';
import { SURFACE_META_KEY } from '../surface';
import { isListedByAuthorities, isRefusedForAnyArguments } from '../surface/entry-authorized';
import { clientRendersAppPages, isAppOnlyTool, isModelOnlyTool } from './ui/app-only-tools';
import { isWidgetCall } from './ui/ui-shared';

type AuthInfoLike = Record<string, unknown> & { sessionId?: string; sessionIdPayload?: { platformType?: string } };

/** What the gate reads of a client's `tools/call`. */
export interface ToolCallGateInput {
  name: string;
  args?: Record<string, unknown>;
  /** The request's `_meta`, which may carry the surface hash of the list the call was made from. */
  requestMeta?: unknown;
  /** The handler context, tagged with the surface the request arrived on. */
  ctx: unknown;
}

/** The surface hash a call says it was made from (`_meta['frontmcp/surface']`), when it sends one. */
export function listedSurfaceOf(requestMeta: unknown): string | undefined {
  if (typeof requestMeta !== 'object' || requestMeta === null) return undefined;
  const listed = Reflect.get(requestMeta, SURFACE_META_KEY);
  return typeof listed === 'string' && /^[0-9a-f]{16}$/.test(listed) ? listed : undefined;
}

/** The request context the call's flow runs in: none yet for a call that starts its own request (`ownRequest`). */
function requestContextOf(scope: Scope, handlerCtx: unknown): FrontMcpContext | undefined {
  if (startsOwnRequest(handlerCtx)) return undefined;
  try {
    return scope.providers.get(FrontMcpContextStorage).getStore();
  } catch {
    return undefined;
  }
}

/**
 * Why the tool's `authorities` hide it from this caller, or `undefined` when they don't: no listing shows it to the
 * caller, its arguments don't change that, and `authorities.scopeMapping` names no scope that would grant it. A tool
 * whose policy reads its arguments is still callable (listings cannot judge it), and a denial the caller can act on
 * (more scopes) keeps its `AUTHORITY_DENIED` answer. A tool with authorities but no engine to check them keeps its
 * configuration error.
 *
 * Exported for FrontMCP's own plugins: its signature can change in a minor release.
 */
export async function authoritiesHiding(
  scope: Scope,
  tool: ToolEntry,
  authInfo: AuthInfoLike,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const authorities = (tool.metadata as unknown as Record<string, unknown>)['authorities'] as
    AuthoritiesMetadata | undefined;
  const engine = scope.authoritiesEngine;
  const contextBuilder = scope.authoritiesContextBuilder;
  if (!authorities || !engine || !contextBuilder) return undefined;
  const name = tool.fullName || tool.name;
  if (await isListedByAuthorities(engine, contextBuilder, authorities, authInfo, name, scope.logger)) return undefined;
  try {
    const input = await argumentsAsParsed(() => tool.parseInput({ name, arguments: args } as never), args);
    const result = await engine.evaluate(authorities, contextBuilder.build(authInfo, input));
    if (result.granted) return undefined;
    const scopeMapping = scope.authoritiesScopeMapping;
    const requiredScopes =
      scopeMapping && result.denial ? resolveRequiredScopes(result.denial, scopeMapping, authorities) : undefined;
    return requiredScopes?.length
      ? undefined
      : `its authorities refuse this caller (${result.deniedBy ?? 'policy denied'})`;
  } catch (error) {
    // A policy that throws leaves the tool out of every listing: it is hidden here too
    return `its authorities failed to answer (${error instanceof Error ? error.message : String(error)})`;
  }
}

function authInfoOf(ctx: unknown): AuthInfoLike {
  return (ctx as { authInfo?: AuthInfoLike } | undefined)?.authInfo ?? {};
}

/** Why `tool` is not offered to this client, whoever its caller is, or `undefined` when it is. */
function notOfferedReason(scope: Scope, tool: ToolEntry, ctx: unknown): string | undefined {
  const authInfo = authInfoOf(ctx);
  const context = requestContextOf(scope, ctx);
  if (isSkillsOnlyRequest(authInfo as never, context)) return 'the request is in skills-only mode';
  if (resolveToolVisibility(tool.metadata) === 'internal') return "it is an internal tool (visibility: 'internal')";
  const surface = callSurfaceOf(ctx);
  if (!isOfferedOnSurface(tool.metadata.availableWhen, surface)) {
    return `availableWhen does not offer it on surface "${surface}"`;
  }
  if (isAppOnlyTool(tool.metadata) && !clientRendersAppPages(scope, context, authInfo)) {
    return 'it is for the MCP Apps page only, and this client renders no page';
  }
  return undefined;
}

/**
 * Why the client cannot call `tool` (it is never listed to this caller), or `undefined` when it can. The flow checks
 * the same, and more (`enabled`, consent, credentials), for every caller.
 */
export async function hiddenToolReason(
  scope: Scope,
  tool: ToolEntry | undefined,
  input: Pick<ToolCallGateInput, 'ctx' | 'args' | 'requestMeta'>,
): Promise<string | undefined> {
  if (!tool) return 'no such tool';
  if (isModelOnlyTool(tool.metadata) && isWidgetCall(input.requestMeta)) return 'it is not for a page to call';
  return (
    notOfferedReason(scope, tool, input.ctx) ??
    (await authoritiesHiding(scope, tool, authInfoOf(input.ctx), input.args ?? {}))
  );
}

/** Whether nothing describes `tool` to the client of `ctx`: it is not listed, and no arguments would let it be called. */
export async function isToolUnknownTo(scope: Scope, tool: ToolEntry, ctx: unknown): Promise<boolean> {
  return notOfferedReason(scope, tool, ctx) !== undefined || isToolRefusedTo(scope, tool, authInfoOf(ctx));
}

/**
 * Whether the tool's `authorities` refuse the caller: a call with `args`, or, without them, one with any arguments
 * (see {@link isRefusedForAnyArguments}).
 */
export async function isToolRefusedTo(
  scope: Pick<ScopeEntry, 'authoritiesEngine' | 'authoritiesContextBuilder' | 'logger'>,
  tool: ToolEntry,
  authInfo: Record<string, unknown>,
  args?: Record<string, unknown>,
): Promise<boolean> {
  const authorities = (tool.metadata as { authorities?: AuthoritiesMetadata }).authorities;
  const { authoritiesEngine: engine, authoritiesContextBuilder: contextBuilder, logger } = scope;
  if (!authorities || !engine || !contextBuilder) return false;
  const name = tool.fullName || tool.name;
  if (!args) return isRefusedForAnyArguments(engine, contextBuilder, authorities, authInfo, name, logger);
  const input = await argumentsAsParsed(() => tool.parseInput({ name, arguments: args } as never), args);
  return !(await isListedByAuthorities(engine, contextBuilder, authorities, authInfo, name, logger, input));
}

/** Whether the client cannot call `tool` (see {@link hiddenToolReason}). */
export async function isToolHiddenFrom(
  scope: Scope,
  tool: ToolEntry | undefined,
  input: Pick<ToolCallGateInput, 'ctx' | 'args' | 'requestMeta'>,
): Promise<boolean> {
  return (await hiddenToolReason(scope, tool, input)) !== undefined;
}

/** Why a tool `availableWhen` keeps out of this environment is hidden, when one of that name exists. */
function availabilityHiding(scope: Scope, name: string): string | undefined {
  const hidden = scope.tools
    .listAllInstances()
    .find((entry) => entry.name === name || entry.fullName === name || entry.metadata.aliases?.includes(name));
  if (!hidden) return undefined;
  return `availableWhen keeps it from this environment (${JSON.stringify(hidden.metadata.availableWhen ?? {})})`;
}

/**
 * The refusal a client's `tools/call` gets before its flow runs, or `undefined` to run it: a `ToolNotFoundError`
 * (JSON-RPC `-32602`) for a tool the client cannot call, unless the call may come from a list the session was shown
 * before: the session's latest list, or the list the call names (`_meta['frontmcp/surface']`) when this session was
 * given it, named the tool (then the flow answers `STALE_TOOL_LIST` or runs). A session this process has no list for
 * is left to the flow when the call names a list. For a tool that exists, development adds why it is hidden to the
 * message; production answers exactly as for an unknown tool.
 */
export async function toolCallRefusal(scope: Scope, input: ToolCallGateInput): Promise<ToolNotFoundError | undefined> {
  let tool: ToolEntry | undefined;
  let reason: string | undefined;
  try {
    // Remote apps discover their tools lazily: load them before looking the name up, as the flow does
    await loadRemoteAppCapabilities(scope, (appId, error) =>
      scope.logger.warn(`Failed to load capabilities for remote app ${appId}: ${error.message}`),
    );
    tool =
      lookupTool(scope, input.name) ??
      (await findPersonTool(scope, input.name, authInfoOf(input.ctx) as Partial<AuthInfo>));
    reason = await hiddenToolReason(scope, tool, input);
  } catch (error) {
    // The flow checks the same again, and answers what failed here
    scope.logger.verbose?.(
      `tools/call gate: could not judge "${escapeControlCharacters(input.name)}", leaving it to the flow: ${String(error)}`,
    );
    return undefined;
  }
  if (reason === undefined) return undefined;
  const rawSessionId = (input.ctx as { authInfo?: { sessionId?: unknown } } | undefined)?.authInfo?.sessionId;
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;
  const listedHere = sessionId !== undefined ? scope.surface?.wasListed(sessionId, input.name) : undefined;
  const listedSurface = listedSurfaceOf(input.requestMeta);
  // A list another session was given says nothing of what this one may call
  const listedInNamedList =
    listedSurface !== undefined && scope.surface?.wasGiven(sessionId, listedSurface)
      ? scope.surface.wasListedIn(listedSurface, input.name)
      : undefined;
  // The session's latest list or a list it was given that the call names showed it, or no list of the session is
  // known here: the flow decides
  if (listedHere === true || listedInNamedList === true) return undefined;
  if (listedHere === undefined && listedSurface !== undefined) return undefined;
  if (!tool) scope.logger.warn(`findTool: tool "${escapeControlCharacters(requestTextForLog(input.name))}" not found`);
  return new ToolNotFoundError(input.name, tool ? reason : availabilityHiding(scope, input.name));
}
