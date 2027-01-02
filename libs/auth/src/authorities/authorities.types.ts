/**
 * Authorities Type Definitions
 *
 * Core types for the built-in RBAC, ABAC, and ReBAC authorization system.
 * These types are used in decorator metadata across all entry types
 * (Tools, Resources, Prompts, Skills, Agents).
 */

import type { PrincipalKind } from '../session/utils/principal';

// ============================================
// RBAC — Role-Based Access Control
// ============================================

/**
 * Role-based policy. At least one of `all` or `any` must be specified.
 *
 * - `all`: user must have **every** listed role (AND)
 * - `any`: user must have **at least one** listed role (OR)
 *
 * When both are set, both conditions must be satisfied.
 */
export interface RbacRolesPolicy {
  /** User must have ALL of these roles */
  all?: string[];
  /** User must have at least ONE of these roles */
  any?: string[];
}

/**
 * Permission-based policy. Same semantics as {@link RbacRolesPolicy}.
 */
export interface RbacPermissionsPolicy {
  /** User must have ALL of these permissions */
  all?: string[];
  /** User must have at least ONE of these permissions */
  any?: string[];
}

// ============================================
// ABAC — Attribute-Based Access Control
// ============================================

/**
 * Operators for ABAC condition evaluation.
 */
export type AbacOperator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'notIn'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'exists'
  | 'empty'
  | 'matches';

/**
 * Dynamic value reference resolved at evaluation time.
 * Used in ABAC conditions and ReBAC resource IDs.
 */
export type DynamicValueRef = { fromInput: string } | { fromClaims: string };

/**
 * A single ABAC condition.
 *
 * Both sides need a value: when the one `path` reads or the one `value` refers to is absent, `null`, an empty text or an
 * empty list, the condition denies, under `not` too. So does one on values of types its operator does not compare: nothing
 * is converted, and `'5'` is a text, not a number. To admit a caller or a call without the value, say so with `empty`,
 * which decides on all of these: `anyOf: [{ empty: true }, { neq }]`. `exists` asks whether a value is there: it decides on
 * an absent one and on `null`, and denies on an empty text and an empty list.
 *
 * @example
 * ```typescript
 * { path: 'user.department', op: 'eq', value: 'engineering' }
 * { path: 'claims.org_id', op: 'eq', value: { fromInput: 'tenantId' } }
 * { path: 'env.NODE_ENV', op: 'in', value: ['staging', 'production'] }
 * { path: 'claims.status', op: 'empty', value: true } // absent, null, '' or []
 * ```
 */
export interface AbacCondition {
  /**
   * Dot-path into the evaluation context envelope.
   * Prefixes: `user.*`, `claims.*`, `input.*`, `env.*`
   */
  path: string;
  /** Comparison operator */
  op: AbacOperator;
  /**
   * Value to compare against.
   * Can be a literal or a {@link DynamicValueRef} resolved at runtime.
   */
  value: unknown;
}

/**
 * Attribute-based policy. At least one of `match` or `conditions` must be specified.
 */
export interface AbacPolicy {
  /**
   * Simple equality checks: each key is a dot-path, value is the expected value.
   * All pairs must match (AND semantics).
   */
  match?: Record<string, unknown>;
  /**
   * Advanced conditions with operators. All conditions must pass (AND semantics).
   */
  conditions?: AbacCondition[];
}

// ============================================
// ReBAC — Relationship-Based Access Control
// ============================================

/**
 * How to resolve a resource ID at evaluation time.
 */
export type ResourceIdRef = string | { fromInput: string } | { fromClaims: string };

/**
 * A relationship-based access check.
 *
 * @example
 * ```typescript
 * { type: 'member', resource: 'site', resourceId: { fromInput: 'siteId' } }
 * { type: 'owner', resource: 'document', resourceId: { fromClaims: 'user.docId' } }
 * ```
 */
export interface RebacPolicy {
  /** Relationship type (e.g., 'owner', 'member', 'viewer') */
  type: string;
  /** Resource type (e.g., 'site', 'org', 'document') */
  resource: string;
  /** Resource identifier — literal string, from input, or from claims */
  resourceId: ResourceIdRef;
}

// ============================================
// Composable Policy (inline object form)
// ============================================

/**
 * A composable authorization policy supporting RBAC, ABAC, ReBAC, and custom evaluators.
 *
 * Multiple fields are combined using `operator` (default `'AND'`).
 * Use `allOf`, `anyOf`, `not` for complex compositions.
 */
/**
 * Async guard function for dynamic authorization checks (DB/Redis/API calls).
 * Returns `true` if granted, or a `string` denial message if denied.
 *
 * @example
 * ```typescript
 * const guard: AuthorityGuardFn = async (ctx) => {
 *   const allowed = await redis.sismember('allowed-tenants', ctx.input['tenantId']);
 *   return allowed ? true : 'tenant not in allowlist';
 * };
 * ```
 */
export type AuthorityGuardFn = (ctx: AuthoritiesEvaluationContext) => boolean | string | Promise<boolean | string>;

export interface AuthoritiesPolicyMetadata {
  /** RBAC: required roles */
  roles?: RbacRolesPolicy;
  /** RBAC: required permissions */
  permissions?: RbacPermissionsPolicy;
  /** ABAC: attribute-based conditions */
  attributes?: AbacPolicy;
  /** ReBAC: relationship-based checks */
  relationships?: RebacPolicy | RebacPolicy[];
  /** Custom evaluator policies (key = evaluator name, value = evaluator-specific config) */
  custom?: Record<string, unknown>;
  /**
   * Async guard functions for dynamic authorization (DB/Redis/API lookups).
   * Each guard runs in sequence. If any returns `false` or a denial string, access is denied.
   * Guards are combined with other policy fields via `operator` (default AND).
   */
  guards?: AuthorityGuardFn[];
  /** How to combine top-level fields. Default: `'AND'` */
  operator?: 'AND' | 'OR';
  /** Negate a nested policy */
  not?: AuthoritiesPolicyMetadata;
  /** At least one nested policy must pass (OR combinator) */
  anyOf?: AuthoritiesPolicyMetadata[];
  /** All nested policies must pass (AND combinator) */
  allOf?: AuthoritiesPolicyMetadata[];
}

// ============================================
// Authority Profiles
// ============================================

/**
 * Global extensible interface for authority profile names.
 * Developers augment this to get type-safe profile references.
 *
 * @example
 * ```typescript
 * declare global {
 *   interface FrontMcpAuthorityProfiles {
 *     admin: true;
 *     authenticated: true;
 *     matchTenant: true;
 *   }
 * }
 * ```
 */

declare global {
  interface FrontMcpAuthorityProfiles {
    [key: string]: true;
  }
}

/**
 * A registered authority profile name.
 * Type-safe when {@link FrontMcpAuthorityProfiles} is augmented.
 */
export type AuthorityProfileName = string & keyof FrontMcpAuthorityProfiles;

// ============================================
// Unified AuthoritiesMetadata
// ============================================

/**
 * The unified `authorities` field accepted by all entry decorators.
 *
 * Three forms:
 * 1. **String** — reference to a registered profile: `'admin'`
 * 2. **String array** — multiple profiles evaluated as AND: `['authenticated', 'matchTenant']`
 * 3. **Policy object** — inline RBAC/ABAC/ReBAC policy
 *
 * @example
 * ```typescript
 * // Profile reference
 * @Tool({ authorities: 'admin' })
 *
 * // Multiple profiles
 * @Tool({ authorities: ['authenticated', 'matchTenant'] })
 *
 * // Inline policy
 * @Tool({ authorities: { roles: { any: ['admin'] }, permissions: { all: ['users:delete'] } } })
 * ```
 */
export type AuthoritiesMetadata = AuthorityProfileName | AuthorityProfileName[] | AuthoritiesPolicyMetadata;

// ============================================
// Evaluation Result
// ============================================

/**
 * Structured denial data from an authorities evaluation.
 */
export interface AuthoritiesDenial {
  /** Which policy type caused the denial */
  kind: 'roles' | 'permissions' | 'attributes' | 'relationships' | 'custom' | 'profile' | 'not' | 'allOf' | 'anyOf';
  /** Dot-path into the policy that failed (e.g., "roles.all", "attributes.conditions[0]") */
  path: string;
  /** Values that were required but missing */
  missing?: string[];
  /** Expected value */
  expected?: unknown;
  /** Actual value found */
  actual?: unknown;
}

/**
 * Result of evaluating an authorities policy.
 */
export interface AuthoritiesResult {
  /** Whether access was granted */
  granted: boolean;
  /** With `granted: false`: the check couldn't be decided (e.g. a value it compares is missing or of another type), so `not` keeps the denial */
  unresolved?: boolean;
  /** Human-readable reason for denial (kept for backward compatibility) */
  deniedBy?: string;
  /** Structured denial data (machine-parsable) */
  denial?: AuthoritiesDenial;
  /** List of policy types that were evaluated (for audit) */
  evaluatedPolicies: string[];
  /** Optional detailed message */
  message?: string;
}

// ============================================
// Relationship Resolver
// ============================================

/**
 * Interface for resolving relationship-based access checks.
 * Implement this to integrate with your authorization backend
 * (e.g., SpiceDB, OpenFGA, custom DB queries).
 */
export interface RelationshipResolver {
  /**
   * Check if a user has a relationship to a resource.
   *
   * @param type - Relationship type (e.g., 'member', 'owner')
   * @param resource - Resource type (e.g., 'site', 'org')
   * @param resourceId - Resolved resource identifier
   * @param userSub - Who the caller is, as `ctx.user.sub`: the subject, with its issuer for a user of another issuer
   * @param ctx - Full evaluation context
   */
  check(
    type: string,
    resource: string,
    resourceId: string,
    userSub: string,
    ctx: AuthoritiesEvaluationContext,
  ): Promise<boolean>;
}

// ============================================
// Evaluation Context
// ============================================

/** The fields of `user` that a claim gives as a list of names. */
export type ListField = 'roles' | 'permissions';

/**
 * Context provided to the evaluation engine for policy checks.
 * Built from AuthInfo + claimsMapping at request time.
 */
export interface AuthoritiesEvaluationContext {
  /** Resolved user information */
  user: {
    /**
     * Who the caller is; undefined for an anonymous one. The subject alone names a user of the server's own issuer. A
     * user of another one (`providerConfig.additionalIssuers`, say) is `issuer-principal:<encoded issuer>:<subject>`.
     */
    sub?: string;
    /** The subject as its issuer names it (or the claim `claimsMapping.userId` names), whichever issuer that is */
    subject?: string;
    /** The issuer that named the subject, when it is not the server's own */
    principalIssuer?: string;
    /** User roles (extracted via claimsMapping) */
    roles: string[];
    /** User permissions (extracted via claimsMapping) */
    permissions: string[];
    /**
     * The lists above whose claim is there, but can't be read as a list of names: they hold the texts of it, if any,
     * and every rule on them is undecided. Guards, custom evaluators and relationships are undecided too, and their code
     * is not called, while one of the lists is named here. A caller without the claim has an empty list, which rules decide on.
     */
    unreadable?: ReadonlyArray<ListField>;
    /**
     * Raw JWT claims, without an `email` that they mark `email_verified: false`. What a `claimsResolver` gives is here
     * as it is
     */
    claims: Record<string, unknown>;
    /** The email is left out of `claims` as nobody verified it: a condition on `claims.email` is undecided */
    isEmailUnverified?: true;
    /**
     * Tenant or organization id: from the claim `claimsMapping.tenantId` names, else the caller's `auth.tenant`. A user
     * of another issuer has only a tenant that issuer may name (`auth.issuerTenants`)
     */
    tenantId?: string;
    /**
     * Who the token speaks for: `'person'`, `'machine'` (a client acting for itself) or `'anonymous'`, as the
     * request was verified (the server's `auth.principal` resolver decides it where one is set), else as the claims
     * name it. A rule matches it as `user.principal`.
     */
    principal?: PrincipalKind;
  };
  /** Tool/prompt input arguments */
  input: Record<string, unknown>;
  /**
   * Set while a list (`tools/list`, say) is made, which has no arguments: a condition whose `path` reads `input.*` is
   * then compared without a value, so an entry stays listed that its arguments decide about. Never set when an entry is
   * used.
   */
  argumentsPending?: boolean;
  /** Runtime environment variables */
  env: Record<string, unknown>;
  /** Relationship resolver for ReBAC checks */
  relationships: RelationshipResolver;
}

// ============================================
// Custom Evaluator
// ============================================

/**
 * Interface for custom authority evaluators.
 * Register via `@FrontMcp({ authorities: { evaluators: { ... } } })`.
 *
 * @example
 * ```typescript
 * const ipAllowListEvaluator: AuthoritiesEvaluator = {
 *   name: 'ipAllowList',
 *   evaluate: async (policy, ctx) => {
 *     const { cidr } = policy as { cidr: string[] };
 *     const allowed = cidr.some(c => isInCidr(ctx.env.remoteIp, c));
 *     return { granted: allowed, evaluatedPolicies: ['custom.ipAllowList'] };
 *   },
 * };
 * ```
 */
export interface AuthoritiesEvaluator {
  /** Evaluator name (must match the key under `custom.*` in policies) */
  name: string;
  /** Evaluate the policy against the context */
  evaluate(policy: unknown, ctx: AuthoritiesEvaluationContext): Promise<AuthoritiesResult>;
}
