/** The sign-in options that decide whether the provider account names the user (`federatedAuth.subjectFrom`). */
export interface SubjectFromOptions {
  federatedAuth?: { subjectFrom?: string };
  authenticate?: unknown;
}

/**
 * Whether the first provider linked names the user, as `federatedAuth.subjectFrom: 'provider'` (the default) has it:
 * not with `'email'`, when a verifier ran, or when a grant expands.
 */
export function subjectFromProvider(options: object, incremental?: boolean): boolean {
  const { federatedAuth, authenticate } = options as SubjectFromOptions;
  return federatedAuth?.subjectFrom !== 'email' && typeof authenticate !== 'function' && !incremental;
}
