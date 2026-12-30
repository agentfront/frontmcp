/** Who named a caller's subject, where that is not said by the subject alone. */
export interface SubjectNaming {
  /**
   * The issuer that named the subject, when a key or a rule has to tell its users from another issuer's; `''` for one
   * that gave no name.
   */
  issuer?: string;
  /** The caller's tenant (`auth.tenant`). */
  tenant?: string;
}

/** What the forms of {@link principalIdentity} start with. */
const PRINCIPAL_FORMS = ['principal:', 'issuer-principal:', 'tenant-principal:'];

/**
 * A signed-in caller as one string: `principal:<sub>`, or `issuer-principal:<encoded issuer>:<sub>` for a subject named
 * with its issuer, since it is unique only within that issuer; either behind `tenant-principal:<encoded tenant>:` for a
 * caller with a tenant.
 */
export function principalIdentity(subject: string, { issuer, tenant }: SubjectNaming = {}): string {
  const identity =
    issuer !== undefined ? `issuer-principal:${encodeURIComponent(issuer)}:${subject}` : `principal:${subject}`;
  return tenant ? `tenant-principal:${encodeURIComponent(tenant)}:${identity}` : identity;
}

/** Whether a string is spelled as {@link principalIdentity} spells a caller. */
export function isPrincipalIdentity(id: string): boolean {
  return PRINCIPAL_FORMS.some((form) => id.startsWith(form));
}

/**
 * A caller where the server's own users are known by their subject alone: that subject, or its
 * {@link principalIdentity} for a subject named with an issuer or a tenant. An own user whose subject is spelled like
 * one gets `principal:<sub>`, so no subject reads as another caller.
 */
export function qualifiedSubject(subject: string, naming: SubjectNaming = {}): string {
  const isPlain = naming.issuer === undefined && !naming.tenant && !isPrincipalIdentity(subject);
  return isPlain ? subject : principalIdentity(subject, naming);
}
