/**
 * Authorities — Built-in RBAC/ABAC/ReBAC authorization for FrontMCP.
 *
 * Importing from this module activates global interface augmentation
 * that adds the `authorities` field to all entry metadata types.
 */

// Side-effect: augment entry metadata interfaces
import './authorities.metadata-augment';

// Types
export type {
  RbacRolesPolicy,
  RbacPermissionsPolicy,
  AbacOperator,
  AbacCondition,
  AbacPolicy,
  DynamicValueRef,
  ResourceIdRef,
  RebacPolicy,
  AuthoritiesPolicyMetadata,
  AuthorityProfileName,
  AuthoritiesMetadata,
  AuthoritiesDenial,
  AuthoritiesResult,
  RelationshipResolver,
  AuthoritiesEvaluationContext,
  AuthoritiesEvaluator,
  AuthorityGuardFn,
} from './authorities.types';

// Profile config types
export type { AuthoritiesClaimsMapping, AuthoritiesConfig, AuthoritiesScopeMapping } from './authorities.profiles';

// Scope mapping
export { resolveRequiredScopes } from './authorities.scope-mapping';

// Zod schemas
export {
  rbacRolesPolicySchema,
  rbacPermissionsPolicySchema,
  abacOperatorSchema,
  abacConditionSchema,
  abacPolicySchema,
  resourceIdRefSchema,
  rebacPolicySchema,
  authoritiesPolicySchema,
  authoritiesMetadataSchema,
  authoritiesClaimsMappingSchema,
  authoritiesConfigSchema,
} from './authorities.schema';

// Evaluation engine
export { AuthoritiesEngine } from './authorities.engine';

// Rule validation
export { findAuthoritiesRuleProblems, findAuthoritiesProfileProblems } from './authorities.validation';
export { findConditionsNeedingValue } from './authorities.missing-values';
export type { ConditionNeedingValue } from './authorities.missing-values';

// Context builder
export {
  AuthoritiesContextBuilder,
  evaluatedCaller,
  isAnonymousSubject,
  principalIssuerOf,
  resolveTenant,
  idTextOf,
  tenantOf,
  tokenTenantOf,
} from './authorities.context';
export type { ClaimsResolverFn, TenantResolver, TokenTenantOptions } from './authorities.context';

// Registries
export { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from './authorities.registry';

// Errors
export { AuthorityDeniedError } from './authorities.errors';
