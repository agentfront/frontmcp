import {
  callerOf,
  isAnonymousSubject,
  principalIssuerOf,
  qualifiedSubject,
  STATELESS_SESSION_ID,
  type FrontMcpContext,
} from '@frontmcp/sdk';

import { featureFlagSessionId } from './feature-flag.session-id';
import type { FeatureFlagContext, FeatureFlagPluginOptions } from './feature-flag.types';

/**
 * The session id the server verified for this request, or `undefined` for a caller without one.
 *
 * Not `ctx.sessionId`: under MCP 2026-07-28 that is whatever `mcp-session-id` the caller sent (or
 * a per-request placeholder), and adapters target by session id (LaunchDarkly and Split.io use it
 * as the key when there is no user), so a caller could name the session a rollout targets. The
 * verified id is the one the server's session check put in `authInfo` (only a session the request
 * presented), the same rule the SDK uses to share `CONTEXT` providers across a session's requests.
 */
export function verifiedSessionId(ctx: FrontMcpContext): string | undefined {
  const verified = ctx.authInfo?.sessionId ?? ctx.authInfo?.extra?.['sessionId'];
  return typeof verified === 'string' && verified.length > 0 && verified !== STATELESS_SESSION_ID
    ? verified
    : undefined;
}

/**
 * The signed-in user the caller authenticated as, or `undefined` for an anonymous caller.
 *
 * An anonymous caller's subject (`anon:…`) is made up by the server, for each request when the
 * caller has no session, so targeting by it would put the caller in a new bucket on every request.
 * Without a user, adapters target the verified session, else `anonymous`.
 *
 * A user of another issuer than the server's own is `issuer-principal:<encoded issuer>:<sub>`, as in every key per
 * caller: its subject is unique only within that issuer. A user a host names in process with another `iss` keeps the
 * subject the host gave, as in authority rules: a rollout targets the name the host knows.
 */
function signedInUserId(ctx: FrontMcpContext): string | undefined {
  const userId = callerOf(ctx.authInfo)?.sub;
  if (userId === undefined || isAnonymousSubject(userId)) return undefined;
  return qualifiedSubject(userId, { issuer: principalIssuerOf(ctx.authInfo) });
}

/**
 * Build the adapter evaluation context for the current caller.
 *
 * Shared by the context-scoped accessor and by the plugin's list/gate hooks. Those hooks used
 * to pass `{}`, which asks a targeted adapter "is this flag on for nobody in particular" — a
 * question it can answer differently from "is it on for THIS caller", letting a gate allow
 * access the caller should not have.
 *
 * An adapter may send the context to a flag service, so it gets a keyed hash of the session id ({@link
 * featureFlagSessionId}).
 */
export function buildFeatureFlagContext(
  ctx: FrontMcpContext | undefined,
  config: Pick<FeatureFlagPluginOptions, 'userIdResolver' | 'attributesResolver'>,
): FeatureFlagContext {
  if (!ctx) return {};

  const sessionId = verifiedSessionId(ctx);
  const userId = config.userIdResolver ? config.userIdResolver(ctx) : signedInUserId(ctx);

  return {
    userId: userId ?? undefined,
    sessionId: sessionId === undefined ? undefined : featureFlagSessionId(sessionId),
    attributes: config.attributesResolver ? config.attributesResolver(ctx) : {},
  };
}
