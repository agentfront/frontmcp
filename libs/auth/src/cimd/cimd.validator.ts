/**
 * CIMD URL Validator with SSRF Protection
 *
 * Validates client_id URLs per CIMD specification and provides
 * Server-Side Request Forgery (SSRF) protection.
 */
import type { LookupAddress } from 'node:dns';

import { classifyIpAddress, isEdgeRuntime, pinnedFetch, type PinnedFetch } from '@frontmcp/utils';

import { CimdSecurityError, InvalidClientIdUrlError } from './cimd.errors';
import type { CimdSecurityConfig } from './cimd.types';

/**
 * Check if a client_id is a CIMD URL (HTTPS URL with path component).
 *
 * Per CIMD spec, a CIMD client_id is an HTTPS URL that:
 * - Uses the https:// scheme
 * - Has a path component (not just the root)
 *
 * @param clientId - The client_id to check
 * @param allowInsecure - Allow HTTP for localhost (testing only)
 * @returns true if this is a CIMD client_id
 */
export function isCimdClientId(clientId: string, allowInsecure = false): boolean {
  if (!clientId || typeof clientId !== 'string') {
    return false;
  }

  try {
    const url = new URL(clientId);

    // Must be HTTPS (or HTTP if allowInsecure is true for localhost)
    if (url.protocol === 'https:') {
      // HTTPS is always allowed
    } else if (url.protocol === 'http:' && allowInsecure && isLocalhostHost(url.hostname)) {
      // HTTP allowed for localhost when testing
    } else {
      return false;
    }

    // Must have a path component (not just '/')
    // Per CIMD spec, the URL must have a path to distinguish from regular OAuth client IDs
    if (!url.pathname || url.pathname === '/') {
      return false;
    }

    return true;
  } catch {
    // Not a valid URL
    return false;
  }
}

/**
 * Check if a hostname is localhost or a loopback address.
 */
function isLocalhostHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower.endsWith('.localhost');
}

/** Whether private addresses are refused for this host: with blockPrivateIPs, for every host but a localhost one under allowInsecureForTesting. */
export function blocksPrivateAddressesFor(hostname: string, securityConfig?: Partial<CimdSecurityConfig>): boolean {
  if (!(securityConfig?.blockPrivateIPs ?? true)) return false;
  return !(securityConfig?.allowInsecureForTesting && isLocalhostHost(hostname));
}

/**
 * Validate a client_id URL for CIMD usage.
 *
 * @param clientId - The client_id to validate
 * @param securityConfig - Optional security configuration
 * @returns The parsed URL object
 * @throws InvalidClientIdUrlError if the URL is invalid
 * @throws CimdSecurityError if the URL violates security policy
 */
export function validateClientIdUrl(clientId: string, securityConfig?: Partial<CimdSecurityConfig>): URL {
  if (!clientId || typeof clientId !== 'string') {
    throw new InvalidClientIdUrlError(clientId || '', 'client_id must be a non-empty string');
  }

  // Parse the URL
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new InvalidClientIdUrlError(clientId, 'Invalid URL format');
  }

  const allowInsecure = securityConfig?.allowInsecureForTesting ?? false;

  // Must be HTTPS (or HTTP for localhost if allowInsecure is true)
  if (url.protocol === 'https:') {
    // HTTPS is always allowed
  } else if (url.protocol === 'http:' && allowInsecure && isLocalhostHost(url.hostname)) {
    // HTTP allowed for localhost when testing
  } else {
    throw new InvalidClientIdUrlError(clientId, `CIMD requires HTTPS, got ${url.protocol.replace(':', '')}`);
  }

  // Must have a path component (not just '/')
  if (!url.pathname || url.pathname === '/') {
    throw new InvalidClientIdUrlError(
      clientId,
      'CIMD client_id URL must have a path component (e.g., /oauth/client-metadata.json)',
    );
  }

  // Security checks
  const config = {
    allowedDomains: securityConfig?.allowedDomains,
    blockedDomains: securityConfig?.blockedDomains,
  };

  // Check domain allow/block lists
  if (config.allowedDomains?.length) {
    if (!isDomainInList(url.hostname, config.allowedDomains)) {
      throw new CimdSecurityError(clientId, `Domain "${url.hostname}" is not in the allowed domains list`);
    }
  }

  if (config.blockedDomains?.length) {
    if (isDomainInList(url.hostname, config.blockedDomains)) {
      throw new CimdSecurityError(clientId, `Domain "${url.hostname}" is blocked`);
    }
  }

  // SSRF protection: block private/internal IPs (but allow localhost when testing)
  if (blocksPrivateAddressesFor(url.hostname, securityConfig)) {
    const ssrfCheck = checkSsrfProtection(url.hostname);
    if (!ssrfCheck.allowed) {
      throw new CimdSecurityError(clientId, ssrfCheck.reason);
    }
  }

  return url;
}

/**
 * Check if a hostname should be blocked for SSRF protection.
 */
interface SsrfCheckResult {
  allowed: boolean;
  reason: string;
  /** For a hostname resolved here, the addresses it resolved to, all checked: the only ones to connect to. */
  addresses?: LookupAddress[];
}

/**
 * Perform SSRF protection checks on a hostname.
 *
 * @param hostname - The hostname to check
 * @returns Result indicating if the hostname is allowed
 */
export function checkSsrfProtection(hostname: string): SsrfCheckResult {
  const lowercaseHostname = hostname.toLowerCase();

  // Block localhost and loopback
  if (
    lowercaseHostname === 'localhost' ||
    lowercaseHostname === 'localhost.localdomain' ||
    lowercaseHostname.endsWith('.localhost')
  ) {
    return { allowed: false, reason: 'Localhost addresses are not allowed' };
  }

  // Check if it's an IP address
  if (isIpAddress(hostname)) {
    const ipCheck = checkIpAddress(hostname);
    if (!ipCheck.allowed) {
      return ipCheck;
    }
  }

  return { allowed: true, reason: '' };
}

/**
 * Resolve a hostname via DNS and validate EVERY resolved address against the
 * private/reserved-range blocklist — the DNS-aware complement to
 * {@link checkSsrfProtection}.
 *
 * SECURITY (SSRF): `checkSsrfProtection` alone only inspects literal-IP and
 * localhost-string hostnames; a hostname like `metadata.attacker.example` whose
 * A-record points at `169.254.169.254` / `10.x` / `127.x` passes it untouched
 * and the subsequent `fetch()` then connects to the internal address. This
 * function closes that gap by resolving the name and rejecting if ANY resolved
 * address is internal.
 *
 * The resolved addresses are returned with the result; {@link fetchPinnedTo}
 * connects to them only, so a second lookup's answer is never used.
 *
 * Degrades gracefully when `node:dns` is unavailable (e.g. a V8-isolate runtime)
 * or the name fails to resolve: an unresolvable name cannot be reached by
 * `fetch()` either, so we fall back to the literal-IP checks that already ran.
 */
export async function resolveAndCheckHostname(hostname: string): Promise<SsrfCheckResult> {
  // Fast path: literal-IP + localhost-string checks (no DNS required).
  const literal = checkSsrfProtection(hostname);
  if (!literal.allowed) return literal;

  // A literal IP was already authoritatively checked above — nothing to resolve.
  if (isIpAddress(hostname)) return { allowed: true, reason: '' };

  // Lazy require so browser/worker bundles never eagerly pull in node:dns.
  let dns: typeof import('node:dns');
  try {
    dns = require('node:dns') as typeof import('node:dns');
  } catch {
    // node:dns is unavailable (non-Node runtime, e.g. a V8-isolate Worker). We
    // cannot resolve to validate, so degrade to the literal-IP checks already
    // performed and rely on the runtime's own egress controls.
    return { allowed: true, reason: '' };
  }

  let addresses: LookupAddress[];
  try {
    const result = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    addresses = Array.isArray(result) ? result : [result as unknown as LookupAddress];
  } catch {
    // node:dns IS available but resolution failed. Fail CLOSED: a transient
    // lookup failure here does NOT prove the host is unreachable — the fetch()
    // performs its own DNS resolution and could still connect to a private
    // address, so refuse to fetch an unvalidated destination.
    return { allowed: false, reason: `DNS resolution failed for "${hostname}"; refusing to fetch an unvalidated host` };
  }

  // An empty resolution means we validated nothing — fail closed rather than
  // letting the subsequent fetch() resolve the name unchecked.
  if (addresses.length === 0) {
    return { allowed: false, reason: `Host "${hostname}" resolved to no addresses` };
  }

  for (const { address } of addresses) {
    if (!address) continue;
    const ipCheck = checkIpAddress(address);
    if (!ipCheck.allowed) {
      return {
        allowed: false,
        reason: `Host "${hostname}" resolves to a blocked address (${address}): ${ipCheck.reason}`,
      };
    }
  }
  return { allowed: true, reason: '', addresses };
}

/**
 * Throwing wrapper around {@link resolveAndCheckHostname} for CIMD fetch paths.
 * Must be called immediately before each outbound `fetch` (initial URL AND every
 * redirect hop) so an attacker-supplied `client_id` host cannot resolve to an
 * internal address.
 *
 * @returns The checked addresses to connect to, when the hostname was resolved
 * @throws CimdSecurityError if the host (or any resolved address) is internal.
 */
export async function assertHostNotSsrf(hostname: string, clientId: string): Promise<LookupAddress[] | undefined> {
  const check = await resolveAndCheckHostname(hostname);
  if (!check.allowed) {
    throw new CimdSecurityError(clientId, check.reason);
  }
  return check.addresses;
}

let dispatchedFetchWarned = false;

/**
 * `fetch` that connects only to `addresses`, the ones the SSRF check approved, keeping the hostname
 * for `Host` and TLS. Plain `fetch` where there are none to pin to (an IP literal, a host the check
 * skipped), no lookup hook (a Worker, a browser), or a dispatcher of its own for `fetch`, such as a
 * proxy, which may resolve the hostname itself: the check then covers the hostname only, said once.
 */
export function fetchPinnedTo(addresses: readonly LookupAddress[] | undefined): PinnedFetch {
  if (!addresses?.length || isEdgeRuntime()) return fetch;
  if (!fetchHasOwnDispatcher()) return pinnedFetch(addresses);
  if (!dispatchedFetchWarned) {
    dispatchedFetchWarned = true;
    console.warn(
      '[frontmcp] CIMD and JWKS fetches go through the dispatcher installed for fetch (a proxy, or an Agent with ' +
        'its own connector or CA): they connect only to the addresses the private-address check approved when ' +
        "fetch uses Node's default dispatcher.",
    );
  }
  return fetch;
}

/** An undici dispatcher, which keeps its settings under symbols. */
type Dispatcher = Record<string | symbol, unknown>;

/** Whether a dispatcher judged before is one of the host application. */
const judgedDispatchers = new WeakMap<Dispatcher, boolean>();

/**
 * Whether `fetch` sends requests through a dispatcher other than the plain `Agent` Node creates for it: one installed
 * with `setGlobalDispatcher` (a proxy, or an `Agent` with options such as a SOCKS connector or a CA, or with an
 * interceptor), or the one `NODE_USE_ENV_PROXY` installs when a proxy is set in the environment. undici 8 installs its
 * dispatcher for Node's `fetch` behind a wrapper, and the dispatcher itself under a second symbol, which is the one
 * judged. Classes are told apart by what they hold: a bundler may change their names.
 */
export function fetchHasOwnDispatcher(): boolean {
  const globals = globalThis as Record<symbol, Dispatcher | undefined>;
  const forFetch = globals[Symbol.for('undici.globalDispatcher.1')];
  const isWrapped = forFetch !== undefined && 'wrapHandler' in forFetch.constructor;
  const dispatcher = (isWrapped ? globals[Symbol.for('undici.globalDispatcher.2')] : undefined) ?? forFetch;
  if (dispatcher === undefined) return false;
  const judged = judgedDispatchers.get(dispatcher) ?? isOfHostApplication(dispatcher);
  judgedDispatchers.set(dispatcher, judged);
  return judged;
}

/** Whether a dispatcher is not the plain `Agent`; one that reads a proxy from the environment holds an agent per route. */
function isOfHostApplication(dispatcher: Dispatcher): boolean {
  const direct = settingOf(dispatcher, 'no proxy agent') as Dispatcher | undefined;
  if (!direct) return !isPlainAgent(dispatcher);
  const hasProxy = ['http proxy agent', 'https proxy agent'].some((route) => settingOf(dispatcher, route) !== direct);
  return hasProxy || !isPlainAgent(direct);
}

/** Whether an `Agent` is as its class creates it, without an option, a client factory or an interceptor of its own. */
function isPlainAgent(agent: Dispatcher): boolean {
  // The class of undici, whose constructor only sets its fields, and not one that extends it
  const isOfUndici = settingOf(Object.getPrototypeOf(agent), 'dispatch') && settingOf(agent, 'factory');
  if (!isOfUndici) return false;
  let plain: Dispatcher;
  try {
    plain = new (agent.constructor as new () => Dispatcher)();
  } catch {
    return false;
  }
  const options = settingOf(agent, 'options') as Record<string, unknown> | undefined;
  const defaults = (settingOf(plain, 'options') ?? {}) as Record<string, unknown>;
  if (!options || agent['dispatch'] !== plain['dispatch']) return false;
  if (settingOf(agent, 'factory') !== settingOf(plain, 'factory')) return false;
  return Object.entries(options).every(([name, value]) => (value ?? undefined) === (defaults[name] ?? undefined));
}

/** What a dispatcher keeps under the symbol of this description. */
function settingOf(dispatcher: Dispatcher, description: string): unknown {
  const key = Object.getOwnPropertySymbols(dispatcher).find((symbol) => symbol.description === description);
  return key && dispatcher[key];
}

/**
 * Check if a string is an IP address (IPv4 or IPv6).
 */
function isIpAddress(hostname: string): boolean {
  // IPv4 pattern: n.n.n.n
  const ipv4Pattern = /^(\d{1,3}\.){3}\d{1,3}$/;
  if (ipv4Pattern.test(hostname)) {
    return true;
  }

  // IPv6 pattern: contains colons (simplified check)
  // Handle bracketed IPv6 (e.g., [::1])
  const cleanHostname = hostname.replace(/^\[|\]$/g, '');
  if (cleanHostname.includes(':')) {
    return true;
  }

  return false;
}

/**
 * Reasons kept verbatim for the ranges this guard has always refused; newer ranges use a generic reason.
 */
const BLOCKED_RANGE_REASONS = new Map<string, string>([
  ['0.0.0.0/8', 'Current network addresses (0.x.x.x) are not allowed'],
  ['10.0.0.0/8', 'Private IP addresses (10.x.x.x) are not allowed'],
  ['100.64.0.0/10', 'Carrier-grade NAT addresses (100.64-127.x.x) are not allowed'],
  ['127.0.0.0/8', 'Loopback addresses (127.x.x.x) are not allowed'],
  ['169.254.0.0/16', 'Link-local addresses (169.254.x.x) are not allowed'],
  ['172.16.0.0/12', 'Private IP addresses (172.16-31.x.x) are not allowed'],
  ['192.0.0.0/24', 'IETF protocol-assignment addresses (192.0.0.0/24) are not allowed'],
  ['192.168.0.0/16', 'Private IP addresses (192.168.x.x) are not allowed'],
  ['224.0.0.0/4', 'Multicast addresses are not allowed'],
  ['255.255.255.255/32', 'Broadcast address is not allowed'],
  ['::/128', 'IPv6 unspecified address (::) is not allowed'],
  ['::1/128', 'IPv6 loopback address (::1) is not allowed'],
  ['fc00::/7', 'IPv6 unique local addresses (fc00::/7) are not allowed'],
  ['fe80::/10', 'IPv6 link-local addresses (fe80::/10) are not allowed'],
]);

/**
 * Check if an IP address is private/internal.
 *
 * SECURITY (GHSA-xx4w-33pp-cmw4): the address is parsed and classified, never matched as text, so
 * every IPv6 spelling of a blocked address — including the IPv4-mapped, -translated, -compatible,
 * NAT64 and 6to4 forms that carry an internal IPv4 address — is refused. Anything that looks like
 * an IP literal but does not parse is refused too.
 */
function checkIpAddress(ip: string): SsrfCheckResult {
  const classification = classifyIpAddress(ip);

  if (!classification) {
    const bareIp = ip.replace(/^\[|\]$/g, '');
    return {
      allowed: false,
      reason: bareIp.includes(':') ? `Malformed IPv6 address: ${bareIp}` : 'Invalid IPv4 address',
    };
  }

  if (classification.range === 'public') {
    return { allowed: true, reason: '' };
  }

  return {
    allowed: false,
    reason:
      BLOCKED_RANGE_REASONS.get(classification.cidr) ??
      `Addresses in the ${classification.range} range (${classification.cidr}) are not allowed`,
  };
}

/**
 * Whether the host of a URL is a domain of the list or under one, with or without a leading `*.`, however either is
 * written: with a trailing dot, in capitals or in Unicode.
 */
function isDomainInList(hostname: string, domainList: readonly string[]): boolean {
  const host = canonicalDomain(hostname);
  return domainList.some((entry) => {
    const domain = canonicalDomain(entry.replace(/^\*\./, ''));
    return host === domain || host.endsWith(`.${domain}`);
  });
}

/** A domain as the URL parser writes it, without a trailing dot; any other text in lower case. */
function canonicalDomain(domain: string): string {
  const name = domain.toLowerCase().replace(/\.$/, '');
  if (/[/:@?#\\\s]/.test(name)) return name;
  try {
    return new URL(`https://${name}`).hostname;
  } catch {
    return name;
  }
}

/**
 * Check if any redirect URIs in the list are localhost-only.
 *
 * This is a warning indicator for development clients that might
 * have accidentally been submitted for production use.
 *
 * @param redirectUris - Array of redirect URIs to check
 * @returns true if all URIs are localhost
 */
export function hasOnlyLocalhostRedirectUris(redirectUris: string[]): boolean {
  if (!redirectUris.length) {
    return false;
  }

  return redirectUris.every((uri) => {
    try {
      const url = new URL(uri);
      const hostname = url.hostname.toLowerCase();
      return (
        hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost')
      );
    } catch {
      return false;
    }
  });
}
