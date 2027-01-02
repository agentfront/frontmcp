/**
 * Authorities Evaluation Context Builder
 *
 * Builds an AuthoritiesEvaluationContext from AuthInfo and claimsMapping.
 * Handles JWT shape differences across IdPs (Auth0, Keycloak, Okta, etc.).
 */

import { getEnv } from '@frontmcp/utils';

import { isAssertionGrantToken } from '../assertion-grants/assertion-grants.tokens';
import { ID_JAG_ENTRY_CLAIM } from '../id-jag/id-jag.constants';
import { detectPrincipal, isAuthPrincipal, type PrincipalKind } from '../session/utils/principal';
import { decidingClaimsOf } from '../utils/deciding-claims';
import { mayIssuerNameTenant, type IssuerTenantOptions } from '../utils/issuer-tenants';
import { qualifiedSubject } from '../utils/principal-identity';
import type { AuthoritiesClaimsMapping } from './authorities.profiles';
import type { AuthoritiesEvaluationContext, ListField, RelationshipResolver } from './authorities.types';

/**
 * Resolve a dot-path value from a nested object.
 * First tries a direct key lookup (for keys containing dots, e.g., Auth0 namespaced claims),
 * then falls back to dot-separated path traversal.
 *
 * @example
 * resolveDotPath({ a: { b: { c: 42 } } }, 'a.b.c') // 42
 * resolveDotPath({ 'https://myapp.com/roles': ['admin'] }, 'https://myapp.com/roles') // ['admin']
 * resolveDotPath({ a: 1 }, 'a.b') // undefined
 */
export function resolveDotPath(obj: Record<string, unknown>, path: string): unknown {
  // Direct key lookup first (handles keys with dots like Auth0 namespaced claims)
  if (path in obj) {
    return obj[path];
  }

  const segments = path.split('.');
  let current: unknown = obj;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** The names a claim gives a caller. `isReadable` is false when the claim is there in a shape that gives none. */
interface NameList {
  names: string[];
  isReadable: boolean;
}

/**
 * A claim as a list of names: a list of texts, or a text of names with spaces between them. An absent or `null` claim is
 * an empty list. Of any other value only the texts of a list are names, and the list is not readable.
 */
function nameListOf(claim: unknown): NameList {
  if (claim === undefined || claim === null) return { names: [], isReadable: true };
  if (typeof claim === 'string') return { names: claim.split(/\s+/).filter(Boolean), isReadable: true };
  if (!Array.isArray(claim)) return { names: [], isReadable: false };
  const names = claim.filter((name): name is string => typeof name === 'string');
  return { names, isReadable: names.length === claim.length };
}

/**
 * The list a mapped claim gives. A value on the way to it that cannot hold it is not an absent claim, and neither is an
 * email that nobody verified, which `claims` has and the ones to decide by do not.
 */
function mappedNameList(claims: Record<string, unknown>, path: string): NameList {
  const claim = resolveDotPath(decidingClaimsOf(claims), path);
  if (claim === undefined && resolveDotPath(claims, path) !== undefined) return { names: [], isReadable: false };
  if (claim !== undefined && claim !== null) return nameListOf(claim);
  return { names: [], isReadable: !isPathBlocked(claims, path) };
}

/**
 * Whether a dot path that {@link resolveDotPath} finds nothing for stops at a value that has no such member whatever it
 * holds: a text, a number, a list by name. Nobody can say then that what the path names is absent.
 */
export function isPathBlocked(obj: Record<string, unknown>, path: string): boolean {
  if (path in obj) return false;
  let current: unknown = obj;
  for (const segment of path.split('.')) {
    if (current === undefined || current === null) return false;
    if (typeof current !== 'object' || (Array.isArray(current) && !/^\d+$/.test(segment))) return true;
    current = (current as Record<string, unknown>)[segment];
  }
  return false;
}

/** The roles and permissions of an evaluation context, and which of the two no rule can decide on. */
function listsOf(
  roles: NameList,
  permissions: NameList,
): Pick<AuthoritiesEvaluationContext['user'], ListField | 'unreadable'> {
  const lists = { roles, permissions };
  const unreadable = (['roles', 'permissions'] as const).filter((field) => !lists[field].isReadable);
  return { roles: roles.names, permissions: permissions.names, ...(unreadable.length > 0 && { unreadable }) };
}

/** The list a `claimsResolver` gives. Without an answer there is none to read, and nobody can say where a text's names end. */
function resolvedNameList(list: unknown): NameList {
  return Array.isArray(list) ? nameListOf(list) : { names: [], isReadable: false };
}

/**
 * The resolver of a context built without `relationshipResolver`. Its `check` answers false, and the
 * engine reports a relationship rule checked against it as unresolved, so a `not` around it never grants.
 */
export const noopRelationshipResolver: RelationshipResolver = {
  async check(): Promise<boolean> {
    return false;
  },
};

/**
 * Function signature for custom claims resolution.
 *
 * `roles` and `permissions` are lists of names, `[]` for a caller who has none, and rules compare each name whole. Any
 * other value is no answer, a text (`'staff,editor'`), `undefined` and `null` included, and every rule on that list
 * denies, under `not` too. Split a text into its names in the resolver.
 */
export type ClaimsResolverFn = (authInfo: Partial<AuthInfoLike>) => {
  roles: string[];
  permissions: string[];
  claims: Record<string, unknown>;
};

/**
 * Minimal shape of AuthInfo that the context builder needs.
 * Avoids hard dependency on @frontmcp/protocol.
 */
export interface AuthInfoLike {
  user?: { sub?: string; roles?: string[]; permissions?: string[]; [key: string]: unknown };
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * The caller's claims, wherever the entry point put them: top-level `user`, or
 * `extra.user` (MCP 2026-07-28 and the HTTP flow's context).
 */
export function resolveAuthUser(authInfo: Partial<AuthInfoLike> | undefined): NonNullable<AuthInfoLike['user']> {
  const extraUser = authInfo?.extra?.['user'];
  if (authInfo?.user) return authInfo.user;
  return typeof extraUser === 'object' && extraUser !== null ? (extraUser as NonNullable<AuthInfoLike['user']>) : {};
}

/**
 * How `auth.tenant` reads a caller's tenant from a verified token: a claim name (a dot path, or a namespaced claim
 * such as `https://example.com/tenant`), or a function of the token's claims. Neither sees an `email` beside
 * `email_verified: false`: it names no tenant, but for a token of an assertion grant, whose entry says which tenants its
 * provider may name.
 */
export type TenantResolver = string | ((claims: Readonly<Record<string, unknown>>) => string | undefined);

/** The tenant `resolver` reads from a verified token's claims: a string or a number, else undefined. */
export function resolveTenant(claims: Record<string, unknown>, resolver: TenantResolver): string | undefined {
  const deciding = isAssertionGrantToken(claims) ? claims : decidingClaimsOf(claims);
  return idTextOf(typeof resolver === 'function' ? resolver(deciding) : resolveDotPath(deciding, resolver));
}

/**
 * An id as text, for a host or a provider that knows a user by a number: `1` and `'1'` are the same id. Undefined for
 * what is none: an empty string, `NaN`, an infinite number and every other type.
 */
export function idTextOf(value: unknown): string | undefined {
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The auth options {@link tokenTenantOf} reads. */
export interface TokenTenantOptions extends IssuerTenantOptions {
  tenant?: TenantResolver;
  tenantRequired?: boolean;
}

/**
 * The tenant a verified token names by `auth.tenant` (undefined without it), and whether the server accepts the token:
 * not when it names none and `auth.tenantRequired` is true, which it is by default with `auth.tenant`. A token whose
 * user another issuer than the server's own named (`principalIssuer`) names only a tenant that issuer may name
 * ({@link mayIssuerNameTenant}); `unlistedTenant` is the one it may not.
 */
export function tokenTenantOf(
  claims: Record<string, unknown>,
  options: TokenTenantOptions | undefined,
  principalIssuer?: string,
): { tenant: string | undefined; accepted: boolean; unlistedTenant?: string } {
  const named = options?.tenant !== undefined ? resolveTenant(claims, options.tenant) : undefined;
  const isListed =
    named === undefined || principalIssuer === undefined || mayIssuerNameTenant(options, principalIssuer, named);
  const tenant = isListed ? named : undefined;
  const required = options?.tenantRequired ?? options?.tenant !== undefined;
  return {
    tenant,
    accepted: !required || tenant !== undefined,
    ...(!isListed && { unlistedTenant: named }),
  };
}

/**
 * The issuer that named the caller's subject when it is not the server's own (`authInfo.extra.principalIssuer`): `''`
 * for a token without an `iss`, which `verifyIssuer: false` accepts.
 */
export function principalIssuerOf(authInfo: object | undefined): string | undefined {
  const issuer = (authInfo as { extra?: Record<string, unknown> } | undefined)?.extra?.['principalIssuer'];
  return typeof issuer === 'string' ? issuer : undefined;
}

/** The caller's tenant, which session verification puts on its auth info when the server sets `auth.tenant`. */
export function tenantOf(authInfo: object | undefined): string | undefined {
  return idTextOf((authInfo as { extra?: Record<string, unknown> } | undefined)?.extra?.['tenant']);
}

/**
 * Whether a subject names no signed-in caller: missing, not a string, empty, or an anonymous placeholder (`anon:…`).
 */
export function isAnonymousSubject(sub: unknown): boolean {
  return typeof sub !== 'string' || sub === '' || sub.startsWith('anon:');
}

/**
 * The signed-in subject of a caller, or undefined for an anonymous one. A caller whose own
 * subject is anonymous stays anonymous, whatever `claimsMapping.userId` resolves to; a mapped
 * user id that is not a usable string falls back to the caller's own subject.
 */
export function signedInSubject(rawSub: unknown, mappedSub?: unknown): string | undefined {
  if (rawSub !== undefined && isAnonymousSubject(rawSub)) return undefined;
  return [mappedSub, rawSub].find((candidate): candidate is string => !isAnonymousSubject(candidate));
}

/**
 * The kind of principal a request speaks for, given its signed-in `subject` (the one `claimsMapping.userId` resolves,
 * else its own `sub`): `'anonymous'` without one; else the kind session verification resolved (`extra.principal`,
 * `'anonymous'` included), else the kind its claims name, with `subject` as the subject when the claims carry no
 * usable one.
 */
export function principalKindOf(
  authInfo: Partial<AuthInfoLike> | undefined,
  claims: Record<string, unknown>,
  subject: string | undefined = signedInSubject(resolveAuthUser(authInfo).sub),
): PrincipalKind {
  if (subject === undefined) return 'anonymous';
  const given = authInfo?.extra?.['principal'];
  if (isAuthPrincipal(given)) return given.kind;
  const detected = detectPrincipal(claims);
  return detected.kind !== 'anonymous' ? detected.kind : detectPrincipal({ ...claims, sub: subject }).kind;
}

/**
 * The server's authorization claims merged with the user's, the user's winning on conflict, so IdP-provided user
 * properties (sub, name, email) take precedence over server-side authorization claims when keys collide.
 */
function mergedClaimsOf(authInfo: Partial<AuthInfoLike>, user: object): Record<string, unknown> {
  const authorization = authInfo?.extra?.['authorization'] as Record<string, unknown> | undefined;
  const authorizationClaims = (authorization?.['claims'] as Record<string, unknown>) ?? {};
  return withCurrentActor({ ...authorizationClaims, ...user });
}

/**
 * The claims of an ID-JAG's token with its current actor alone in `act`: those that acted before are for information,
 * and no rule may go by them (RFC 8693 §4.1). A tool finds them all in the claims of its auth info.
 */
function withCurrentActor(claims: Record<string, unknown>): Record<string, unknown> {
  const { act } = claims;
  if (claims[ID_JAG_ENTRY_CLAIM] === undefined || typeof act !== 'object' || act === null) return claims;
  const { act: _earlier, ...current } = act as Record<string, unknown>;
  return { ...claims, act: current };
}

/**
 * How an evaluation context names a caller: `sub` tells a user of another issuer from the server's own of that subject.
 */
export function evaluatedCaller(
  subject: string | undefined,
  principalIssuer: string | undefined,
): Pick<AuthoritiesEvaluationContext['user'], 'sub' | 'subject' | 'principalIssuer'> {
  return {
    sub: subject === undefined ? undefined : qualifiedSubject(subject, { issuer: principalIssuer }),
    subject,
    ...(principalIssuer !== undefined && { principalIssuer }),
  };
}

/** The `env.*` of an evaluation context: the runtime's environment variables, read when a rule names one. */
const runtimeEnv: Record<string, unknown> = new Proxy(
  {},
  { get: (_target, name) => (typeof name === 'string' ? getEnv(name) : undefined) },
);

/**
 * Options for building an evaluation context.
 */
export interface AuthoritiesContextBuilderOptions {
  claimsMapping?: AuthoritiesClaimsMapping;
  claimsResolver?: ClaimsResolverFn;
  relationshipResolver?: RelationshipResolver;
  /**
   * Whether an issuer other than the server's own may place its users in a tenant, for a caller with these claims.
   * Without it, the claim `claimsMapping.tenantId` names counts only for the server's own users.
   */
  mayIssuerNameTenant?: (issuer: string, tenant: string, claims: Readonly<Record<string, unknown>>) => boolean;
  /** Told once when the `claimsResolver` gives a text in place of a list. */
  logger?: { warn(message: string): void };
}

/** The resolvers that were said to give a text: rules are evaluated many times in a request. */
const resolversWithText = new WeakSet<ClaimsResolverFn>();

/**
 * Builds AuthoritiesEvaluationContext from request-time AuthInfo.
 */
export class AuthoritiesContextBuilder {
  private readonly claimsMapping: AuthoritiesClaimsMapping | undefined;
  private readonly claimsResolver: ClaimsResolverFn | undefined;
  private readonly relationshipResolver: RelationshipResolver;
  private readonly mayIssuerNameTenant: NonNullable<AuthoritiesContextBuilderOptions['mayIssuerNameTenant']>;
  private readonly logger: AuthoritiesContextBuilderOptions['logger'];

  constructor(options: AuthoritiesContextBuilderOptions = {}) {
    this.claimsMapping = options.claimsMapping;
    this.claimsResolver = options.claimsResolver;
    this.relationshipResolver = options.relationshipResolver ?? noopRelationshipResolver;
    this.mayIssuerNameTenant = options.mayIssuerNameTenant ?? (() => false);
    this.logger = options.logger;
  }

  /** Whether a relationship resolver was configured; without one every relationship check denies as unresolved. */
  get hasRelationshipResolver(): boolean {
    return this.relationshipResolver !== noopRelationshipResolver;
  }

  /**
   * Build an evaluation context from AuthInfo and tool input.
   */
  build(
    authInfo: Partial<AuthInfoLike>,
    input: Record<string, unknown> = {},
    env: Record<string, unknown> = runtimeEnv,
  ): AuthoritiesEvaluationContext {
    const principalIssuer = principalIssuerOf(authInfo);

    // If a custom claimsResolver is provided, use it directly
    if (this.claimsResolver) {
      const resolved = this.claimsResolver(authInfo);
      this.warnAboutTexts(this.claimsResolver, resolved);
      const user = resolveAuthUser(authInfo);
      const subject = signedInSubject(user.sub);
      const tenantId = tenantOf(authInfo);
      return {
        user: {
          ...evaluatedCaller(subject, principalIssuer),
          ...listsOf(resolvedNameList(resolved.roles), resolvedNameList(resolved.permissions)),
          claims: resolved.claims,
          ...(tenantId !== undefined && { tenantId }),
          principal: principalKindOf(authInfo, mergedClaimsOf(authInfo, user), subject),
        },
        input,
        env,
        relationships: this.relationshipResolver,
      };
    }

    // Extract raw claims from various sources
    const user = resolveAuthUser(authInfo);
    const authorization = authInfo?.extra?.['authorization'] as Record<string, unknown> | undefined;
    const rawClaims = mergedClaimsOf(authInfo, user);

    // Resolve roles via claimsMapping or fallback
    let roles: NameList;
    if (this.claimsMapping?.roles) {
      roles = mappedNameList(rawClaims, this.claimsMapping.roles);
    } else {
      // Fallback chain: user.roles → authorization.scopes → [].
      // OAuth scopes are used as a roles fallback for OAuth integrations where
      // scopes effectively serve as role assignments (e.g., 'admin', 'read').
      // Configure explicit claimsMapping.roles to avoid this behavior.
      roles = nameListOf(
        (user as Record<string, unknown>)['roles'] ??
          (authorization as Record<string, unknown> | undefined)?.['scopes'],
      );
    }

    // Resolve permissions via claimsMapping or fallback
    let permissions: NameList;
    if (this.claimsMapping?.permissions) {
      permissions = mappedNameList(rawClaims, this.claimsMapping.permissions);
    } else {
      permissions = nameListOf((user as Record<string, unknown>)['permissions']);
    }

    // Anonymous callers have no sub, so `user.sub exists` excludes them
    const claims = decidingClaimsOf(rawClaims);
    const mappedSub = this.claimsMapping?.userId ? resolveDotPath(claims, this.claimsMapping.userId) : undefined;
    const subject = signedInSubject(user.sub, mappedSub);
    return {
      user: {
        ...evaluatedCaller(subject, principalIssuer),
        ...listsOf(roles, permissions),
        claims,
        ...(claims !== rawClaims && { isEmailUnverified: true as const }),
        tenantId: this.mappedTenantOf(claims, principalIssuer) ?? tenantOf(authInfo),
        principal: principalKindOf(authInfo, rawClaims, subject),
      },
      input,
      env,
      relationships: this.relationshipResolver,
    };
  }

  /** Say once for a resolver which list it gave as a text, without the text: a name can be a person's. */
  private warnAboutTexts(resolver: ClaimsResolverFn, resolved: ReturnType<ClaimsResolverFn>): void {
    const texts = (['roles', 'permissions'] as const).filter((field) => typeof resolved[field] === 'string');
    if (!this.logger || texts.length === 0 || resolversWithText.has(resolver)) return;
    resolversWithText.add(resolver);
    this.logger.warn(
      `authorities: the claimsResolver gave a text for ${texts.map((field) => `\`${field}\``).join(' and ')}, where a list ` +
        'of names is expected. Every rule on a list it gives as a text denies, and so does every guard, custom ' +
        'evaluator and relationship: split the text in the resolver, or return [] for a caller who has none (BC2-510).',
    );
  }

  /**
   * The tenant the claim `claimsMapping.tenantId` names for a caller whose issuer may not name it: `user.tenantId` is
   * undefined for them, as for a caller whose token names no tenant.
   */
  unlistedTenantOf(authInfo: Partial<AuthInfoLike>): string | undefined {
    const principalIssuer = principalIssuerOf(authInfo);
    if (this.claimsResolver || principalIssuer === undefined) return undefined;
    const claims = decidingClaimsOf(mergedClaimsOf(authInfo, resolveAuthUser(authInfo)));
    const tenant = this.claimedTenantOf(claims);
    return tenant === undefined || this.mayIssuerNameTenant(principalIssuer, tenant, claims) ? undefined : tenant;
  }

  /** The tenant the claim `claimsMapping.tenantId` names, when the issuer that named the user may name it. */
  private mappedTenantOf(claims: Record<string, unknown>, principalIssuer: string | undefined): string | undefined {
    const tenant = this.claimedTenantOf(claims);
    if (tenant === undefined || principalIssuer === undefined) return tenant;
    return this.mayIssuerNameTenant(principalIssuer, tenant, claims) ? tenant : undefined;
  }

  /** The tenant the claim `claimsMapping.tenantId` names, whoever issued it. */
  private claimedTenantOf(claims: Record<string, unknown>): string | undefined {
    const claim = this.claimsMapping?.tenantId;
    return claim ? idTextOf(resolveDotPath(claims, claim)) : undefined;
  }
}
