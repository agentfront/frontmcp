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
  /**
   * Whether the server a token names is not checked: servers that share an issuer on purpose (`local.issuer`). Another
   * configured address (`FRONTMCP_PUBLIC_URL`, `expectedAudience`, allowed hosts) does not make servers share tokens.
   */
  addressConfigured: boolean;
}

/**
 * Whether a server accepts a token by the issuing server it names: always when servers share an issuer on purpose;
 * otherwise when the token names no server or names this one.
 */
export function acceptsIssuingServer(claims: Record<string, unknown>, check: IssuingServerCheck): boolean {
  const server = claims[ISSUING_SERVER_CLAIM];
  return check.addressConfigured || server === undefined || server === check.serverName;
}
