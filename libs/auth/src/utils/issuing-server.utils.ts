/** The claim naming the server (its `info.name`) that issued a token. */
export const ISSUING_SERVER_CLAIM = 'frontmcp_server';

/** The claim a server named `serverName` puts on the tokens it issues: none without a name. */
export function issuingServerClaim(serverName: string | undefined): Record<string, string> {
  return serverName ? { [ISSUING_SERVER_CLAIM]: serverName } : {};
}

/** Whether a token's claims name a server other than `serverName` as the one that issued it; one naming none does not. */
export function namesAnotherServer(claims: Record<string, unknown>, serverName: string | undefined): boolean {
  const server = claims[ISSUING_SERVER_CLAIM];
  return server !== undefined && server !== serverName;
}
