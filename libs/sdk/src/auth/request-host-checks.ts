/** `future.strictRequestHost`: what the request Host may decide, and the warnings while it is off. */

import type { ScopeEntry } from '../common';
import { isLoopbackAddress } from '../server/security/resolve-allowed-hosts';

/** Whether the server turned on the 2.0 request Host checks (`future.strictRequestHost`). */
export function strictRequestHost(scope: Pick<ScopeEntry, 'metadata'> | undefined): boolean {
  return scope?.metadata?.future?.strictRequestHost === true;
}

/** The hostnames, ports left out, that a list of `Host` values names, without the loopback names. */
export function nonLoopbackHostnames(hosts: readonly string[] | undefined): string[] {
  const names = new Set<string>();
  for (const host of hosts ?? []) {
    const name = hostnameOf(host);
    if (name && !isLoopbackAddress(name)) names.add(name);
  }
  return [...names];
}

/** The hostname of a `Host` value, lowercased, without its port. */
function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  try {
    return new URL(`http://${trimmed}`).hostname;
  } catch {
    return trimmed;
  }
}

/** Local or remote mode whose issuer follows any Host, while `future.strictRequestHost` is off. */
export const CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING =
  'Auth takes client assertions (private_key_jwt) for the address each request names, since nothing pins its ' +
  "issuer: an assertion a client signed for another server's token endpoint is accepted when the request's Host " +
  'names that server, with or without auth.expectedAudience. Set FRONTMCP_PUBLIC_URL (or auth.local.issuer, or ' +
  'security.dnsRebindingProtection.allowedHosts / FRONTMCP_ALLOWED_HOSTS), or set future: { strictRequestHost: true } ' +
  'to take only assertions for the addresses auth.expectedAudience lists, and none without it (an assertion for a ' +
  'loopback address is still taken). 2.0 refuses them by default.';

/** Local or remote mode with a configured address but no `local.issuer`, while `future.strictRequestHost` is off. */
export const ISSUING_SERVER_NOT_CHECKED_WARNING =
  'Auth has a configured address (FRONTMCP_PUBLIC_URL, FRONTMCP_PUBLIC_HOST, auth.expectedAudience or allowed ' +
  'hosts) but no auth.local.issuer, so it does not check which server issued a token: a token for this address that another ' +
  'server with the same JWT_SECRET or signing key issued is accepted. Set future: { strictRequestHost: true } to ' +
  'refuse a token whose frontmcp_server names another server (one that names no server is still accepted); 2.0 ' +
  'does this by default. Servers that share tokens on purpose set the same auth.local.issuer.';

/** Transparent mode, audience from several configured allowed hosts, while `future.strictRequestHost` is off. */
export function severalAllowedHostsWarning(hostnames: readonly string[]): string {
  return (
    'Transparent auth takes the token audience from the host each request names, and the allowed hosts ' +
    `(security.dnsRebindingProtection.allowedHosts or FRONTMCP_ALLOWED_HOSTS) name ${hostnames.join(', ')}, so a ` +
    'token issued for any of them is accepted. Set auth.expectedAudience to the audience of this server, or set ' +
    'future: { strictRequestHost: true } to take no audience from several allowed hosts now; 2.0 does this by default.'
  );
}

/** Transparent mode with `future.strictRequestHost`, several configured allowed hosts and no configured audience. */
export function severalAllowedHostsStrictWarning(hostnames: readonly string[]): string {
  return (
    `Transparent auth with future.strictRequestHost takes no token audience from the allowed hosts, since they name ` +
    `${hostnames.join(', ')}: tokens that carry an aud claim are refused, apart from one for this server's loopback ` +
    'address in development and tests. Set auth.expectedAudience to the audience of this server.'
  );
}
