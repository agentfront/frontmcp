/**
 * FrontMcpAuthContextImpl — Concrete implementation of FrontMcpAuthContext.
 *
 * Takes raw auth info and an optional AuthoritiesClaimsMapping, resolves
 * roles/permissions using the same `resolveDotPath` utility used by the
 * authorities engine, and exposes convenience query methods.
 */

import {
  resolveAuthUser,
  resolveDotPath,
  signedInSubject,
  tenantOf,
  type ClaimsResolverFn,
} from '../authorities/authorities.context';
import type { AuthoritiesClaimsMapping } from '../authorities/authorities.profiles';
import { detectPrincipal, isAuthPrincipal, type AuthPrincipal } from '../session/utils/principal';
import { decidingClaimsOf } from '../utils/deciding-claims';
import type { FrontMcpAuthContext, FrontMcpAuthUser } from './frontmcp-auth-context';

/**
 * Minimal shape of incoming auth info that FrontMcpAuthContextImpl accepts.
 * Intentionally loose so it can accept both MCP SDK AuthInfo shapes and
 * FrontMCP's own future FrontMcpAuthInfo.
 */
export interface AuthContextSourceInfo {
  /** OAuth token (if present) */
  token?: string;
  /** Client ID */
  clientId?: string;
  /** OAuth scopes */
  scopes?: string[];
  /** Token expiry (epoch seconds) */
  expiresAt?: number;
  /** User object — shape varies by IdP */
  user?: {
    sub?: string;
    name?: string;
    email?: string;
    picture?: string;
    roles?: string[];
    permissions?: string[];
    [key: string]: unknown;
  };
  /** Session ID (string or nested object with `id` field) */
  sessionId?: string;
  /** Extended claims / metadata */
  extra?: Record<string, unknown>;
  /** Allow additional top-level keys for forward-compat */
  [key: string]: unknown;
}

/**
 * Coerce a value into a readonly string array.
 * Handles: string[] (filter non-strings), string (space-split), other (empty).
 */
function toStringArray(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string');
  }
  if (typeof value === 'string') {
    return value.split(/\s+/).filter(Boolean);
  }
  return [];
}

/**
 * The principal of a request with signed-in `subject` (undefined for an anonymous caller, who is always
 * `'anonymous'`): the one session verification resolved (`extra.principal`, `'anonymous'` included), else the one
 * the claims name, with `subject` as the subject when the claims carry no usable one.
 */
function principalOf(
  source: AuthContextSourceInfo,
  rawClaims: Record<string, unknown>,
  subject: string | undefined,
): AuthPrincipal {
  const given = source.extra?.['principal'];
  const found = isAuthPrincipal(given) ? given : detectPrincipal(rawClaims);
  if (subject === undefined) {
    return Object.freeze(found.kind === 'anonymous' ? found : { ...found, kind: 'anonymous' });
  }
  if (found === given || found.kind !== 'anonymous') return Object.freeze(found);
  return Object.freeze(detectPrincipal({ ...rawClaims, sub: subject }));
}

/**
 * Concrete implementation of {@link FrontMcpAuthContext}.
 *
 * Constructed via {@link buildAuthContext} factory — not intended for direct instantiation
 * by application code (though it is exported for testing purposes).
 */
export class FrontMcpAuthContextImpl implements FrontMcpAuthContext {
  readonly user: FrontMcpAuthUser;
  readonly isAnonymous: boolean;
  readonly principal: AuthPrincipal;
  readonly mode: string;
  readonly sessionId: string;
  readonly scopes: readonly string[];
  readonly claims: Readonly<Record<string, unknown>>;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];

  constructor(
    source: AuthContextSourceInfo,
    claimsMapping?: AuthoritiesClaimsMapping,
    claimsResolver?: ClaimsResolverFn,
  ) {
    // -- User identity -------------------------------------------------
    const rawUser: NonNullable<AuthContextSourceInfo['user']> = resolveAuthUser(source);
    const mappedSub =
      !claimsResolver && claimsMapping?.userId
        ? resolveDotPath(decidingClaimsOf(this.buildRawClaims(source)), claimsMapping.userId)
        : undefined;
    const signedInSub = signedInSubject(rawUser.sub, mappedSub);
    const sub = signedInSub ?? (typeof rawUser.sub === 'string' ? rawUser.sub : '');

    const tenantId = tenantOf(source);
    this.user = Object.freeze({
      sub,
      name: rawUser.name,
      email: rawUser.email,
      picture: rawUser.picture,
      ...(tenantId !== undefined && { tenantId }),
    });

    // -- Anonymous detection -------------------------------------------
    this.isAnonymous = signedInSub === undefined;

    // -- Principal: the one the request was verified with, else the one the claims name ----------
    this.principal = principalOf(source, this.buildRawClaims(source), signedInSub);

    // -- Mode: never 'authenticated' for a caller no one signed in as ----
    const extraAuth = source.extra?.['authorization'] as Record<string, unknown> | undefined;
    const declaredMode = source.extra?.['authMode'] ?? extraAuth?.['mode'];
    const publicCaller =
      this.isAnonymous ||
      source.extra?.['isPublic'] === true ||
      (rawUser as Record<string, unknown>)['anonymous'] === true;
    const mode = String(declaredMode ?? (publicCaller ? 'public' : 'authenticated'));
    this.mode = this.isAnonymous && mode === 'authenticated' ? 'public' : mode;

    // -- Session ID ----------------------------------------------------
    this.sessionId = typeof source.sessionId === 'string' ? source.sessionId : '';

    // -- Scopes --------------------------------------------------------
    this.scopes = Object.freeze(
      Array.isArray(source.scopes) ? source.scopes.filter((s): s is string => typeof s === 'string') : [],
    );

    // -- Claims, roles and permissions: a claimsResolver decides all three, as it does for the authorities
    if (claimsResolver) {
      const resolved = claimsResolver(source);
      this.claims = Object.freeze({ ...resolved.claims });
      this.roles = Object.freeze([...toStringArray(resolved.roles)]);
      this.permissions = Object.freeze([...toStringArray(resolved.permissions)]);
      return;
    }

    const rawClaims = this.buildRawClaims(source);
    this.claims = Object.freeze({ ...rawClaims });
    const deciding = decidingClaimsOf(rawClaims);

    // -- Roles ---------------------------------------------------------
    if (claimsMapping?.roles) {
      this.roles = Object.freeze([...toStringArray(resolveDotPath(deciding, claimsMapping.roles))]);
    } else {
      this.roles = Object.freeze([
        ...toStringArray((rawUser as Record<string, unknown>)['roles'] ?? (extraAuth?.['scopes'] as unknown) ?? []),
      ]);
    }

    // -- Permissions ---------------------------------------------------
    if (claimsMapping?.permissions) {
      this.permissions = Object.freeze([...toStringArray(resolveDotPath(deciding, claimsMapping.permissions))]);
    } else {
      this.permissions = Object.freeze([...toStringArray((rawUser as Record<string, unknown>)['permissions'] ?? [])]);
    }
  }

  // -- Query methods -------------------------------------------------

  hasRole(role: string): boolean {
    return this.roles.includes(role);
  }

  hasAllRoles(roles: readonly string[]): boolean {
    return roles.every((r) => this.roles.includes(r));
  }

  hasAnyRole(roles: readonly string[]): boolean {
    return roles.some((r) => this.roles.includes(r));
  }

  hasPermission(permission: string): boolean {
    return this.permissions.includes(permission);
  }

  hasAllPermissions(permissions: readonly string[]): boolean {
    return permissions.every((p) => this.permissions.includes(p));
  }

  hasAnyPermission(permissions: readonly string[]): boolean {
    return permissions.some((p) => this.permissions.includes(p));
  }

  hasScope(scope: string): boolean {
    return this.scopes.includes(scope);
  }

  hasAllScopes(scopes: readonly string[]): boolean {
    return scopes.every((s) => this.scopes.includes(s));
  }

  hasAnyScope(scopes: readonly string[]): boolean {
    return scopes.some((s) => this.scopes.includes(s));
  }

  // -- Internal helpers ----------------------------------------------

  /**
   * Build the merged raw claims map from user fields + extra.authorization.claims.
   * Mirrors the logic in AuthoritiesContextBuilder.build().
   */
  private buildRawClaims(source: AuthContextSourceInfo): Record<string, unknown> {
    const rawUser = resolveAuthUser(source);
    const extraAuth = source.extra?.['authorization'] as Record<string, unknown> | undefined;
    const authorizationClaims = (extraAuth?.['claims'] as Record<string, unknown>) ?? {};
    return {
      ...authorizationClaims,
      ...rawUser,
    };
  }
}
