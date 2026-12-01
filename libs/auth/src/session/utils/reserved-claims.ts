import { PRINCIPAL_KIND_CLAIMS } from './principal';

/** How {@link reservePrincipalClaims} treats the claims FrontMCP reads to tell a person from a machine. */
export interface ReservePrincipalClaimsOptions {
  /** `future.reservedClaims`: drop them, with no notice. Otherwise they are kept and named in a notice. */
  reserved: boolean;
  /** Where the notice goes: the server's logger. */
  warn: (message: string) => void;
}

const RESERVED_CLAIMS_IN_2 =
  'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md' +
  '#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine';

/** Whether this process has said which claims an `authenticate()` verifier returned that tell a person from a machine. */
let principalClaimsNoticeGiven = false;

function principalClaimsNotice(claimNames: string[]): string {
  const listFormat = new Intl.ListFormat('en', { type: 'conjunction' });
  const quoted = listFormat.format(claimNames.map((name) => `"${name}"`));
  return (
    `auth.authenticate returned the claim${claimNames.length > 1 ? 's' : ''} ${quoted}. ` +
    `FrontMCP reads ${listFormat.format(claimNames)} to tell a person from a machine. ` +
    'From 2.0 it sets them itself and drops them from verifier claims. ' +
    'Set future: { reservedClaims: true } in @FrontMcp to do that now. ' +
    `See ${RESERVED_CLAIMS_IN_2}`
  );
}

/**
 * The claims of a local `authenticate()` verifier to put in the token FrontMCP issues. With `reserved`, those in
 * {@link PRINCIPAL_KIND_CLAIMS} are dropped, so the principal comes only from claims FrontMCP sets. Without it they
 * are kept as in 1.x, and the first verifier claims that hold one are named in a notice given once per process.
 */
export function reservePrincipalClaims(
  claims: Readonly<Record<string, unknown>>,
  options: ReservePrincipalClaimsOptions,
): Readonly<Record<string, unknown>> {
  if (options.reserved) {
    return Object.fromEntries(Object.entries(claims).filter(([key]) => !PRINCIPAL_KIND_CLAIMS.has(key)));
  }
  const principalClaimNames = Object.keys(claims).filter((key) => PRINCIPAL_KIND_CLAIMS.has(key));
  if (!principalClaimsNoticeGiven && principalClaimNames.length > 0) {
    principalClaimsNoticeGiven = true;
    options.warn(principalClaimsNotice(principalClaimNames));
  }
  return claims;
}
