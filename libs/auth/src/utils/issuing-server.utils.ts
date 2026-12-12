/** The claim naming the server (its `info.name`) that issued a token. */
export const ISSUING_SERVER_CLAIM = 'frontmcp_server';

/** The claim a server named `serverName` puts on the tokens it issues: none without a name. */
export function issuingServerClaim(serverName: string | undefined): Record<string, string> {
  return serverName ? { [ISSUING_SERVER_CLAIM]: serverName } : {};
}

/** What a server knows about itself when it checks the issuing server a token names. */
export interface IssuingServerCheck {
  /** This server's `info.name`. */
  serverName: string | undefined;
  /** Whether a server address is configured (`FRONTMCP_PUBLIC_URL`, `local.issuer`, `expectedAudience`, allowed hosts). */
  addressConfigured: boolean;
}

/**
 * Whether a server accepts a token by the issuing server it names: always with a configured address; otherwise when
 * the token names no server or names this one.
 */
export function acceptsIssuingServer(claims: Record<string, unknown>, check: IssuingServerCheck): boolean {
  const server = claims[ISSUING_SERVER_CLAIM];
  return check.addressConfigured || server === undefined || server === check.serverName;
}
