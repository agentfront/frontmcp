/**
 * The user a per-user store keeps records for: its bare subject, or a subject qualified by issuer and/or tenant.
 */

/** A subject that names a user only together with its issuer or tenant, and the key that holds them all. */
export interface QualifiedUser {
  /** The subject alone (`sub`). */
  readonly sub: string;
  /** The subject with its issuer and/or tenant, such as `<issuer>.<tenant>:<sub>` in base64url. */
  readonly qualified: string;
}

/** Who a per-user record belongs to: a bare subject keeps the key it always had; a qualified user has its own. */
export type UserStoreOwner = string | QualifiedUser;

/**
 * What every qualified user's records start with right after a store's prefix or namespace. No key of a bare subject
 * starts with it there, so no subject, whatever its form, reaches a qualified user's records, or the reverse.
 */
export const QUALIFIED_USER_FAMILY = 'q:';

export function qualifiedUser(sub: string, qualified: string): QualifiedUser {
  return { sub, qualified };
}

export function isQualifiedUser(owner: UserStoreOwner): owner is QualifiedUser {
  return typeof owner !== 'string';
}

/** The subject of `owner`, qualified or not. */
export function subjectOfOwner(owner: UserStoreOwner): string {
  return isQualifiedUser(owner) ? owner.sub : owner;
}

/**
 * The part of a store key that names `owner`: for a bare subject, `family` (the store's own) and the subject, exactly
 * as before; for a qualified user, {@link QUALIFIED_USER_FAMILY}, then `family`, then the qualified key.
 */
export function userStoreKeyPart(owner: UserStoreOwner, family: string, encode = (id: string) => id): string {
  return isQualifiedUser(owner)
    ? `${QUALIFIED_USER_FAMILY}${family}${encode(owner.qualified)}`
    : `${family}${encode(owner)}`;
}

/** Whether two owners are the same user of a store. */
export function isSameOwner(left: UserStoreOwner, right: UserStoreOwner): boolean {
  if (isQualifiedUser(left) || isQualifiedUser(right)) {
    return isQualifiedUser(left) && isQualifiedUser(right) && left.qualified === right.qualified;
  }
  return left === right;
}
