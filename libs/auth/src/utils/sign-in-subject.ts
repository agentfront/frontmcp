/** The sign-in options that decide whether `federatedAuth.subjectFrom: 'provider'` names the user. */
export interface SubjectFromOptions {
  federatedAuth?: { subjectFrom?: string };
  authenticate?: unknown;
}

/** Whether `federatedAuth.subjectFrom: 'provider'` names the user: not when a verifier ran or a grant expands. */
export function subjectFromProvider(options: object, incremental?: boolean): boolean {
  const { federatedAuth, authenticate } = options as SubjectFromOptions;
  return federatedAuth?.subjectFrom === 'provider' && typeof authenticate !== 'function' && !incremental;
}
