import { type LoginConfig } from '../options/interfaces';

/** What a verified sign-in states about its user: the `email` and `name` of the token, and its other claims. */
export interface SignInProfile {
  email?: string;
  name?: string;
  claims?: Record<string, unknown>;
}

/**
 * The email and name typed in a field of the sign-in form: one `login.fields` declares, or the built-in form's own.
 * The provider picker always has an email field. A `login.render` page without `login.fields` declares none.
 */
export function typedProfile(
  login: Pick<LoginConfig, 'fields' | 'render'> | undefined,
  submitted: { email?: string; name?: string },
  { providerPicker = false }: { providerPicker?: boolean } = {},
): { email?: string; name?: string } {
  const isField = (name: 'email' | 'name'): boolean => {
    if (providerPicker && name === 'email') return true;
    return login?.fields ? Object.hasOwn(login.fields, name) : login?.render === undefined;
  };
  return {
    ...(submitted.email && isField('email') && { email: submitted.email }),
    ...(submitted.name && isField('name') && { name: submitted.name }),
  };
}

/**
 * The profile of a sign-in that `authenticate()` verified. The `email` and `name` among the claims it returned are the
 * user's; for one it does not state, the typed one counts, and a typed email is marked `email_verified: false`.
 */
export function verifiedProfile(
  verifierClaims: Readonly<Record<string, unknown>> | undefined,
  typed: { email?: string; name?: string },
): SignInProfile {
  const { email: statedEmail, name: statedName, ...rest } = verifierClaims ?? {};
  const stated = { email: textOf(statedEmail), name: textOf(statedName) };
  const isTypedEmail = stated.email === undefined && !!typed.email;
  const claims = isTypedEmail ? { ...rest, email_verified: false } : rest;
  return {
    email: stated.email ?? typed.email,
    name: stated.name ?? typed.name,
    ...(Object.keys(claims).length > 0 && { claims }),
  };
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
