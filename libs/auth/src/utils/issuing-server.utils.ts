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
  /** Whether the server a token names is not checked: only servers that share a configured issuer on purpose. */
  addressConfigured: boolean;
}

/**
 * Whether a server accepts a token by the issuing server it names: always when servers share an issuer on purpose;
 * otherwise when the token names this server. A server without a name puts no claim on its tokens and expects none.
 */
export function acceptsIssuingServer(claims: Record<string, unknown>, check: IssuingServerCheck): boolean {
  return check.addressConfigured || claims[ISSUING_SERVER_CLAIM] === (check.serverName || undefined);
}
