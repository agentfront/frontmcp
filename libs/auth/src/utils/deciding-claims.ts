/**
 * The claims to decide by: without an `email` that they say nobody verified (`email_verified: false`, or the text
 * `'false'`), as one the user typed at the sign-in. Claims that say nothing of it are given back as they are.
 */
export function decidingClaimsOf<Claims extends Readonly<Record<string, unknown>>>(claims: Claims): Claims {
  const { email, email_verified: verified, ...rest } = claims;
  if (email === undefined || (verified !== false && verified !== 'false')) return claims;
  return { ...rest, email_verified: verified } as unknown as Claims;
}
