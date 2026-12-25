// SDK-specific Authorization types (not in @frontmcp/auth barrel due to name conflict)
import type { AuthPrincipal, RawZodShape, SessionIdPayload, UserClaim } from '@frontmcp/auth';
import { isAuthPrincipal, sessionIdPayloadSchema, userClaimSchema } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';

// Re-export non-conflicting session types from @frontmcp/auth
export { aiPlatformTypeSchema, userClaimSchema, sessionIdPayloadSchema } from '@frontmcp/auth/schemas';
export type { TransportProtocolType, AIPlatformType, UserClaim, SessionIdPayload } from '@frontmcp/auth';
export type { AuthPrincipal, PrincipalKind, PrincipalResolver } from '@frontmcp/auth';

export interface Authorization {
  token: string;
  user: UserClaim;
  /**
   * Who the token speaks for: a person who signed in, a machine (a client acting for itself) or no one, with its
   * subject, client, authentication time and grant type. Session verification sets it: as the claims name it, or as
   * the auth options' `principal` resolver decides.
   */
  principal?: AuthPrincipal;
  session?: {
    id: string;
    /** Payload may be undefined when session validation failed but ID is passed for transport lookup */
    payload?: SessionIdPayload;
  };
  /**
   * The issuer that named the subject when it is not the server's own: a transparent token's issuer, or the `sub_id`
   * of a token this server signed. The subject names a principal only together with it.
   */
  principalIssuer?: string;
  /**
   * The issuer of the scope's own sign-in, on a server whose apps sign users in in more than one way
   * (`ScopeEntry.signInIssuer`): what is kept per caller names the scope's own users with it. For a user a host names in
   * process with another issuer, that issuer.
   */
  signInIssuer?: string;
  /** The caller's tenant, read from the verified token as the auth options' `tenant` says; undefined without one. */
  tenant?: string;
}

export const sessionIdSchema = z.object({
  id: z.string(),
  /** Payload is optional - may be undefined when session validation failed but ID is passed for transport lookup */
  payload: sessionIdPayloadSchema.optional(),
} satisfies RawZodShape<{ id: string; payload?: SessionIdPayload }>);

export const authorizationSchema = z.object({
  token: z.string(),
  session: sessionIdSchema.optional(),
  user: userClaimSchema,
  principal: z.custom<AuthPrincipal>(isAuthPrincipal).optional(),
  principalIssuer: z.string().optional(),
  signInIssuer: z.string().optional(),
  tenant: z.string().optional(),
} satisfies RawZodShape<Authorization>);
