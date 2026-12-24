import { sha256Hex } from '@frontmcp/utils';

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

/**
 * A subject made from a value alone: its hash, in the form of a UUID. With `ignoreCase`, the hash of its lower-case
 * form, so values that differ in letter case only make one subject.
 */
export function subjectOfValue(value: string, { ignoreCase = false }: { ignoreCase?: boolean } = {}): string {
  const hash = sha256Hex(ignoreCase ? value.toLowerCase() : value);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
