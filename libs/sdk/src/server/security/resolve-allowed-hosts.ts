/**
 * Default `allowedHosts` derivation for DNS-rebinding protection
 * (GHSA-mc9g-v2cp-vfff).
 *
 * Protection is on by default, which is only workable if the default allow-list
 * is right without configuration. It is derived from what the server actually
 * binds: the names a client can legitimately use to reach *this* process.
 */

import type { CorsOptions } from '../../common/types/options/http/interfaces';

/** An IPv4 loopback address (127.0.0.0/8) as `URL` writes it, never a DNS name such as `127.example.com`. */
const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Loopback spellings a local client may use, in `Host`-header form. */
export const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];

export interface DeriveAllowedHostsInput {
  /** Resolved bind address (e.g. '127.0.0.1', '0.0.0.0', '::'). */
  bindAddress?: string;
  /** Listening TCP port, when the server listens on one. */
  port?: number;
  /** The loopback names the listener answers under (see {@link loopbackNamesOf}). @default LOOPBACK_NAMES */
  loopbackNames?: readonly string[];
  /** Unix socket path — when set there is no TCP host to derive. */
  socketPath?: string;
  /** Configured issuer / public URL, so a deployed server keeps working. */
  issuer?: string;
  /** Extra hosts from `FRONTMCP_ALLOWED_HOSTS`. */
  extraHosts?: string[];
}

/**
 * Canonicalize an IP literal or hostname.
 *
 * IPv6 has many spellings of one address — `::1`, `0:0:0:0:0:0:0:1` and
 * `0000:...:0001` are the same loopback — and so has IPv4 (`127.1`), so a
 * textual compare misses most of them. `URL` canonicalizes them; a hostname
 * comes out lowercased.
 */
function canonicalizeAddress(address: string): string {
  const bare = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  try {
    return new URL(bare.includes(':') ? `http://[${bare}]` : `http://${bare}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return bare;
  }
}

/**
 * True when the address only accepts connections from this machine.
 *
 * Classifying a loopback listener as routable would disable the derived
 * DNS-rebinding allow-list on exactly the server the attack targets, so every
 * spelling of loopback has to resolve here.
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = canonicalizeAddress(address);
  return (
    normalized === '::1' ||
    normalized === 'localhost' ||
    IPV4_LOOPBACK.test(normalized) ||
    // IPv4-mapped IPv6 loopback, which `URL` renders as `::ffff:7f00:1`.
    normalized === '::ffff:7f00:1' ||
    normalized.startsWith('::ffff:127.')
  );
}

/** What became of the other loopback address at a loopback listener's port: held too, absent here, or another's. */
export type LoopbackPartner = 'pending' | 'held' | 'absent' | 'taken';

/** The other loopback address a browser may try for `localhost`: `::1` beside `127.0.0.1`, and the reverse. */
export function loopbackPartnerOf(bindAddress: string | undefined): string | undefined {
  const address = bindAddress ? canonicalizeAddress(bindAddress) : undefined;
  if (address === '127.0.0.1') return '::1';
  if (address === '::1') return '127.0.0.1';
  return undefined;
}

/**
 * The loopback names, in `Host` form, a listener on `bindAddress` answers under: all of them once it holds both
 * loopback addresses of its port, or the machine has no other one for a process to listen on; only its own address
 * while the other is pending or another process's. A bind without a partner address keeps {@link LOOPBACK_NAMES}.
 */
export function loopbackNamesOf(bindAddress: string | undefined, partner: LoopbackPartner): string[] {
  if (!loopbackPartnerOf(bindAddress) || partner === 'held' || partner === 'absent') return [...LOOPBACK_NAMES];
  return [loopbackPartnerOf(bindAddress) === '::1' ? '127.0.0.1' : '[::1]'];
}

/** Both `host` and `host:port` — `Host` omits the port on 80/443. */
function withAndWithoutPort(host: string, port?: number): string[] {
  return port ? [host, `${host}:${port}`] : [host];
}

/** Extract the `Host`-header form of a URL, ignoring anything unparseable. */
function hostFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when the bind address means "reachable from the network".
 *
 * A wildcard bind, or a specific non-loopback NIC, is a deployed server: the
 * names clients dial it by (a DNS name behind a proxy, a load-balancer host)
 * are not knowable from inside the process.
 */
export function isRoutableBind(address: string | undefined): boolean {
  if (!address) return false;
  return !isLoopbackAddress(address);
}

/**
 * Derive the hosts a request may legitimately name.
 *
 * A loopback-bound server is only reachable as a loopback name, so the derived
 * list is exact and can be enforced as-is — which is precisely the DNS-rebinding
 * threat model (the attacker rebinds a domain to the victim's 127.0.0.1).
 *
 * A server bound to a routable address is reached by names this process cannot
 * enumerate. `deriveAllowedHosts` returns what it can (the loopback aliases, the
 * bound NIC, the issuer host); the caller decides whether that is enough to
 * enforce — see {@link shouldEnforceDerivedHosts}.
 */
export function deriveAllowedHosts(input: DeriveAllowedHostsInput): string[] {
  const hosts = new Set<string>();

  // A Unix-socket server has no TCP host at all; the socket's filesystem
  // permissions are the boundary, and clients send an arbitrary placeholder
  // Host. Returning an empty list disables host checking for that transport.
  if (input.socketPath) return [];

  for (const name of input.loopbackNames ?? LOOPBACK_NAMES) {
    for (const value of withAndWithoutPort(name, input.port)) hosts.add(value);
  }

  const bindAddress = input.bindAddress?.trim();
  if (bindAddress && !isLoopbackAddress(bindAddress) && bindAddress !== '0.0.0.0' && bindAddress !== '::') {
    // A specific NIC address is itself a name a client can dial.
    const literal = bindAddress.includes(':') && !bindAddress.startsWith('[') ? `[${bindAddress}]` : bindAddress;
    for (const value of withAndWithoutPort(literal, input.port)) hosts.add(value);
  }

  const issuerHost = hostFromUrl(input.issuer);
  if (issuerHost) {
    hosts.add(issuerHost);
    // An issuer URL usually elides the default port; a proxied request may still
    // carry it, so accept both spellings.
    const [name] = issuerHost.split(':');
    if (!issuerHost.includes(':') && input.port) hosts.add(`${name}:${input.port}`);
  }

  for (const extra of input.extraHosts ?? []) {
    const trimmed = extra.trim();
    if (trimmed) hosts.add(trimmed);
  }

  return [...hosts];
}

/** The hostname of a `Host` value, without its port. */
export function hostnameOf(host: string): string {
  try {
    return new URL(`http://${host.trim()}`).hostname;
  } catch {
    return host.trim().toLowerCase();
  }
}

/** The hostnames, ports left out, that two lists of `Host` values both name: a browser keeps one cookie jar for each. */
export function sharedHostnames(first: readonly string[], second: readonly string[]): string[] {
  const others = new Set(second.map(hostnameOf));
  return [...new Set(first.map(hostnameOf))].filter((name) => name !== '' && others.has(name));
}

/** The origins an explicit CORS config admits, or `undefined` when it admits any origin. */
export function corsAllowedOrigins(cors: CorsOptions | false | undefined): string[] | undefined {
  const origin = cors === false ? undefined : cors?.origin;
  if (origin === undefined || origin === false) return [];
  if (typeof origin === 'string') return origin === '*' ? undefined : [origin];
  if (Array.isArray(origin)) return origin.includes('*') ? undefined : origin;
  return undefined;
}

export interface DeriveAllowedOriginsInput {
  /** Listening TCP port. */
  port?: number;
  /** The loopback names the listener answers under. @default LOOPBACK_NAMES */
  loopbackNames?: readonly string[];
  /** Configured issuer / public URL; its origin is the server's own. */
  issuer?: string;
  /** Origins the CORS config admits. */
  extraOrigins?: string[];
}

/**
 * Derive the `Origin` values a loopback-bound server accepts: its own pages under every loopback
 * spelling, its issuer, and the origins CORS admits. A request with no `Origin` is never checked.
 */
export function deriveAllowedOrigins(input: DeriveAllowedOriginsInput): string[] {
  const origins = new Set<string>();
  const port = input.port ? `:${input.port}` : '';
  for (const scheme of ['http', 'https']) {
    for (const name of input.loopbackNames ?? LOOPBACK_NAMES) origins.add(`${scheme}://${name}${port}`);
  }
  const issuerOrigin = originFromUrl(input.issuer);
  if (issuerOrigin) origins.add(issuerOrigin);
  for (const extra of input.extraOrigins ?? []) {
    const trimmed = extra.trim();
    if (trimmed) origins.add(trimmed);
  }
  return [...origins];
}

function originFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a DERIVED (not operator-supplied) host list may be enforced.
 *
 * Enforcing a derived list on a routable bind would 403 every request that
 * arrives under the deployment's real hostname — a proxied server upgrading a
 * patch version would go dark. So a derived list is enforced only when the
 * server is loopback-bound, or when the operator gave us a public name to add
 * (an issuer URL or FRONTMCP_ALLOWED_HOSTS). Otherwise the caller should warn
 * and leave Host checking off until `allowedHosts` is configured.
 */
export function shouldEnforceDerivedHosts(input: DeriveAllowedHostsInput): boolean {
  if (input.socketPath) return false;

  // Only a USABLE public name counts. An unparseable issuer would otherwise
  // flip enforcement on while `deriveAllowedHosts` drops it, leaving a list of
  // loopback hosts that 403s every request arriving on the real hostname.
  const hasExplicitName = hostFromUrl(input.issuer) !== undefined || (input.extraHosts ?? []).some((h) => h.trim());
  if (hasExplicitName) return true;

  // Without a known port the derived list cannot match a real `Host` header
  // (which carries one for every non-default port), so there is nothing usable
  // to enforce. A host that constructs the adapter without telling it what it
  // listens on gets no derived enforcement rather than a list that rejects
  // everything.
  if (input.port === undefined) return false;

  return !isRoutableBind(input.bindAddress);
}

/** Parse the `FRONTMCP_ALLOWED_HOSTS` escape hatch (comma-separated); none where the runtime has no `process`. */
export function allowedHostsFromEnv(
  env: NodeJS.ProcessEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
): string[] | undefined {
  const raw = env?.['FRONTMCP_ALLOWED_HOSTS']?.trim();
  if (!raw) return undefined;
  const hosts = raw
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : undefined;
}
