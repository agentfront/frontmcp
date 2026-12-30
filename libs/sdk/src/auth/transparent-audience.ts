/**
 * The audience a transparent-mode token must name, from the server's configuration only (#1393).
 */

import { ambiguousAudienceHosts, deriveExpectedAudience, type TransparentAudienceConfig } from '@frontmcp/auth';
import { getNodeEnv } from '@frontmcp/utils';

import { defaultHttpPort, isPublicUrlPinned, normalizeEntryPrefix, type ScopeEntry } from '../common';
import { getVercelProductionUrl } from '../common/utils/vercel-url.utils';
import { TransparentAudienceRequiredError } from '../errors';
import { normalizeHost } from '../server/security/host-validation';
import {
  allowedHostsFromEnv,
  hostnameOf,
  isLoopbackAddress,
  LOOPBACK_NAMES,
} from '../server/security/resolve-allowed-hosts';

/** The audience settings of transparent auth. */
export interface TransparentAudienceOptions {
  expectedAudience?: string | string[];
  audienceFromRequestHost?: boolean;
}

/** The hosts DNS-rebinding protection checks the request host against: none while it is off. */
export function checkedAllowedHosts(scope: ScopeEntry): string[] | undefined {
  const protection = scope.metadata.http?.security?.dnsRebindingProtection;
  return protection?.enabled === false ? undefined : (protection?.allowedHosts ?? allowedHostsFromEnv());
}

/** Whether a server with no configured audience accepts its loopback address: only in development and tests. */
export function acceptsLoopbackAudience(): boolean {
  let nodeEnv: string | undefined;
  try {
    nodeEnv = getNodeEnv();
  } catch {
    return false;
  }
  return nodeEnv === 'development' || nodeEnv === 'test';
}

/** The audience configuration of a transparent server, with the hostnames its checked allowed hosts name. */
function audienceConfig(options: TransparentAudienceOptions, scope: ScopeEntry): TransparentAudienceConfig {
  const hostnames = (checkedAllowedHosts(scope) ?? []).map(hostnameOf).filter((name) => !isLoopbackAddress(name));
  return {
    expectedAudience: options.expectedAudience,
    audienceFromRequestHost: options.audienceFromRequestHost,
    publicUrlPinned: isPublicUrlPinned(),
    allowedHostnames: hostnames,
  };
}

/** Refuse to start transparent mode whose allowed hosts name several hosts and nothing else sets the audience. */
export function assertTransparentAudienceConfigured(options: TransparentAudienceOptions, scope: ScopeEntry): void {
  const hosts = ambiguousAudienceHosts(audienceConfig(options, scope));
  if (hosts.length) throw new TransparentAudienceRequiredError(hosts);
}

/**
 * The audiences a transparent-mode token must name: `expectedAudience`; else the server's address, from the pinned
 * `FRONTMCP_PUBLIC_URL`, a request host listed in the allowed hosts when they name one host, or, with
 * `audienceFromRequestHost`, any request host; else the production address Vercel names; else, in development and
 * tests, its loopback address on `http.port`.
 * None otherwise, which refuses every token that names an audience.
 */
export function transparentTokenAudiences(
  options: TransparentAudienceOptions,
  requestBaseUrl: string,
  scope: ScopeEntry,
): string[] {
  const configured = options.expectedAudience;
  if (configured) {
    return Array.isArray(configured) ? configured : [configured];
  }
  if (
    isPublicUrlPinned() ||
    options.audienceFromRequestHost ||
    (isAllowedHost(requestBaseUrl, scope) && !ambiguousAudienceHosts(audienceConfig(options, scope)).length)
  ) {
    return deriveExpectedAudience(requestBaseUrl);
  }
  const entryPath = normalizeEntryPrefix(scope.entryPath);
  const vercelUrl = vercelAudienceUrl(scope);
  if (vercelUrl) {
    return deriveExpectedAudience(`${vercelUrl}${entryPath}`);
  }
  if (!acceptsLoopbackAudience()) {
    return [];
  }
  const port = scope.metadata.http?.port ?? defaultHttpPort();
  return LOOPBACK_NAMES.flatMap((host) => deriveExpectedAudience(`http://${host}:${port}${entryPath}`));
}

/** The production address Vercel names, for a server whose allowed hosts name none. */
export function vercelAudienceUrl(scope: ScopeEntry): string | undefined {
  return checkedAllowedHosts(scope)?.length ? undefined : getVercelProductionUrl();
}

/** Whether the host of `requestBaseUrl` is one of the allowed hosts. */
function isAllowedHost(requestBaseUrl: string, scope: ScopeEntry): boolean {
  const allowedHosts = checkedAllowedHosts(scope);
  if (!allowedHosts?.length) {
    return false;
  }
  let requestHost: string;
  try {
    requestHost = normalizeHost(new URL(requestBaseUrl).host);
  } catch {
    return false;
  }
  return allowedHosts.some((allowedHost) => normalizeHost(allowedHost) === requestHost);
}
