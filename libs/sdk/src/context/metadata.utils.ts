/**
 * Metadata Utilities
 *
 * Shared utilities for extracting request metadata from HTTP headers.
 */

import { isProxyTrusted } from '../common/utils/path.utils';
import type { RequestMetadata } from './frontmcp-context';
import { parseTraceContext, type TraceContext } from './trace-context';

/** Where the client IP may legitimately come from, beyond the headers. */
export interface ClientIpOptions {
  /** Socket peer address, e.g. `req.socket.remoteAddress`. The only unforgeable source. */
  peerAddress?: string;
  /** Overrides the `FRONTMCP_TRUST_PROXY` environment default. */
  trustProxy?: boolean;
  /** Overrides the `FRONTMCP_TRUSTED_PROXY_DEPTH` environment default. */
  trustedProxyDepth?: number;
}

/** How request headers become a context's metadata. */
export interface MetadataOptions extends ClientIpOptions {
  /** Whether to keep a header besides `x-frontmcp-*` in `customHeaders` (`http.forwardHeaders`). */
  forwardsHeader?: (name: string) => boolean;
}

/**
 * The proxy trust `throttle.ipFilter` gives a context's client address. `trustProxy: true` reads it
 * from `X-Forwarded-For`, counting back `trustedProxyDepth` hops, as `FRONTMCP_TRUST_PROXY` does;
 * `false` or no `ipFilter` leaves the decision to the environment.
 */
export function proxyTrustOf(
  throttle: { ipFilter?: { trustProxy?: boolean; trustedProxyDepth?: number } } | undefined,
): Omit<ClientIpOptions, 'peerAddress'> {
  const ipFilter = throttle?.ipFilter;
  return ipFilter?.trustProxy === true ? { trustProxy: true, trustedProxyDepth: ipFilter.trustedProxyDepth } : {};
}

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_ZONE_ID_PATTERN = /^[A-Za-z0-9_.~-]+$/;

function isIpv4(value: string): boolean {
  const match = IPV4_PATTERN.exec(value);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    // Reject leading zeros: `0177.0.0.1` is octal in some resolvers and decimal here.
    if (octet.length > 1 && octet.startsWith('0')) return false;
    return Number(octet) <= 255;
  });
}

/**
 * Whether `value` is a well-formed IPv6 address.
 *
 * Parses rather than pattern-matches. A character-class-and-count heuristic accepts `:`,
 * `1:2:3`, `1::2::3` and `::ffff:999.999.999.999`, and this value becomes a rate-limit and
 * IP-filter identity — so a malformed one is a key an attacker chose.
 */
function isIpv6(value: string): boolean {
  const zoneStart = value.indexOf('%');
  // A zone id names a local interface (RFC 6874). It is kept, so it must not smuggle a delimiter.
  if (zoneStart !== -1 && !IPV6_ZONE_ID_PATTERN.test(value.slice(zoneStart + 1))) return false;
  const text = zoneStart === -1 ? value : value.slice(0, zoneStart);
  if (text.length === 0) return false;

  let head = text;
  let embedded = 0;

  // A trailing dotted-quad stands for the last two groups and must be a valid IPv4.
  const lastColon = head.lastIndexOf(':');
  const tail = lastColon === -1 ? '' : head.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIpv4(tail)) return false;
    const groupsBeforeQuad = head.slice(0, lastColon + 1);
    head = groupsBeforeQuad.endsWith('::') ? groupsBeforeQuad : groupsBeforeQuad.slice(0, -1);
    embedded = 2;
  }

  const halves = head.split('::');
  if (halves.length > 2) return false;

  const countGroups = (part: string): number | null => {
    if (part === '') return 0;
    const groups = part.split(':');
    for (const group of groups) {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(group)) return null;
    }
    return groups.length;
  };

  const headCount = countGroups(halves[0]);
  if (headCount === null) return false;

  if (halves.length === 1) {
    return headCount + embedded === 8;
  }

  const tailCount = countGroups(halves[1]);
  if (tailCount === null) return false;

  // `::` stands for at least one group of zeros.
  return headCount + tailCount + embedded <= 7;
}

/**
 * Whether `value` is an IP address we are willing to key on.
 *
 * A forwarded header is free text. Without this check a caller can send
 * `x-forwarded-for: <anything>` and mint an arbitrary rate-limit bucket, or smuggle a
 * delimiter into a storage key built from it.
 */
function isIpAddress(value: string): boolean {
  const candidate = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return candidate.includes(':') ? isIpv6(candidate) : isIpv4(candidate);
}

/** The eight 16-bit groups of an IPv6 address that `isIpv6` accepted, without its zone id. */
function ipv6Groups(address: string): number[] {
  let head = address;
  const embeddedGroups: number[] = [];
  const lastColon = head.lastIndexOf(':');
  const tail = head.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    embeddedGroups.push(octets[0] * 256 + octets[1], octets[2] * 256 + octets[3]);
    const groupsBeforeQuad = head.slice(0, lastColon + 1);
    head = groupsBeforeQuad.endsWith('::') ? groupsBeforeQuad : groupsBeforeQuad.slice(0, -1);
  }

  const parseGroups = (part: string | undefined): number[] =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : [];
  const [left, right] = head.split('::');
  const leftGroups = parseGroups(left);
  if (right === undefined) return [...leftGroups, ...embeddedGroups];

  const rightGroups = [...parseGroups(right), ...embeddedGroups];
  const zeroGroups = new Array<number>(8 - leftGroups.length - rightGroups.length).fill(0);
  return [...leftGroups, ...zeroGroups, ...rightGroups];
}

/** RFC 5952 text for eight groups: lower case, no leading zeros, the longest run of two or more zero groups as `::`. */
function formatIpv6(groups: number[]): string {
  let runStart = -1;
  let runLength = 0;
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {
      index++;
      continue;
    }
    let end = index;
    while (end < groups.length && groups[end] === 0) end++;
    if (end - index > runLength) {
      runStart = index;
      runLength = end - index;
    }
    index = end;
  }

  const hexGroups = groups.map((group) => group.toString(16));
  if (runLength < 2) return hexGroups.join(':');
  const before = hexGroups.slice(0, runStart).join(':');
  const after = hexGroups.slice(runStart + runLength).join(':');
  return `${before}::${after}`;
}

/** One spelling per client (#1975): `::ffff:a.b.c.d` becomes `a.b.c.d`, any other IPv6 address its RFC 5952 form. */
function canonicalIp(address: string): string {
  const unbracketed = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  if (!unbracketed.includes(':')) return unbracketed;

  const zoneStart = unbracketed.indexOf('%');
  const zone = zoneStart === -1 ? '' : unbracketed.slice(zoneStart);
  const groups = ipv6Groups(zoneStart === -1 ? unbracketed : unbracketed.slice(0, zoneStart));

  const isIpv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isIpv4Mapped) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return formatIpv6(groups) + zone;
}

function normalizeIp(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return isIpAddress(trimmed) ? canonicalIp(trimmed) : undefined;
}

function readTrustedProxyDepth(): number {
  try {
    if (typeof process !== 'undefined' && process.env) {
      const parsed = Number(process.env['FRONTMCP_TRUSTED_PROXY_DEPTH']);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // No process env — fall through to the default.
  }
  return 1;
}

/** A depth is only usable if it is a positive integer, however it was supplied. */
function normalizeDepth(depth: number | undefined): number {
  if (depth === undefined) return readTrustedProxyDepth();
  return Number.isInteger(depth) && depth > 0 ? depth : readTrustedProxyDepth();
}

function headerValues(header: unknown): string[] {
  if (typeof header === 'string') return header.split(',');
  if (Array.isArray(header)) {
    return header.filter((entry): entry is string => typeof entry === 'string').flatMap((entry) => entry.split(','));
  }
  return [];
}

/**
 * Extract request metadata from headers.
 *
 * @param headers - HTTP headers object
 * @param options - Socket peer address, proxy-trust overrides and the `http.forwardHeaders` matcher
 * @returns Extracted metadata including user-agent, content-type, client IP, and custom headers
 */
export function extractMetadata(headers: Record<string, unknown>, options?: MetadataOptions): RequestMetadata {
  const customHeaders: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (typeof value === 'string' && keepsCustomHeader(lowerKey, options)) {
      customHeaders[lowerKey] = value;
    }
  }

  return {
    userAgent: typeof headers['user-agent'] === 'string' ? headers['user-agent'] : undefined,
    contentType: typeof headers['content-type'] === 'string' ? headers['content-type'] : undefined,
    accept: typeof headers['accept'] === 'string' ? headers['accept'] : undefined,
    clientIp: extractClientIp(headers, options),
    customHeaders,
  };
}

function keepsCustomHeader(lowerKey: string, options: MetadataOptions | undefined): boolean {
  return lowerKey.startsWith('x-frontmcp-') || options?.forwardsHeader?.(lowerKey) === true;
}

/** Metadata a caller hands an in-process call (`DirectCallOptions.metadata`). */
export interface InProcessRequestMetadata {
  userAgent?: string;
  clientIp?: string;
  customHeaders?: Record<string, string>;
}

/**
 * Whether a handler context starts its own request, in a new request context: one marked `ownRequest`, or a direct call
 * with its own headers (`metadata`, #709) or platform bindings (`platformEnv`, #706). Nothing of a request around it,
 * such as its skills-only mode, applies to it.
 */
export function startsOwnRequest(handlerCtx: unknown): boolean {
  const ctx = handlerCtx as { ownRequest?: unknown; metadata?: unknown; platformEnv?: unknown } | undefined;
  return ctx?.ownRequest === true || Boolean(ctx?.metadata) || ctx?.platformEnv !== undefined;
}

/**
 * The request metadata and trace context for an in-process call (#709), read the way HTTP
 * headers are: only `x-frontmcp-*` custom headers and those `http.forwardHeaders` names are kept,
 * the client IP must be an IP address, and an `x-frontmcp-trace-id` header continues that trace.
 *
 * @param input - The metadata the caller passed with the call
 * @param options - The `http.forwardHeaders` matcher
 * @returns Metadata and trace context for the call's request context
 */
export function inProcessRequestContext(
  input: InProcessRequestMetadata,
  options: Pick<MetadataOptions, 'forwardsHeader'> = {},
): {
  metadata: RequestMetadata;
  traceContext: TraceContext;
} {
  const headers: Record<string, unknown> = { 'user-agent': input.userAgent };
  for (const [key, value] of Object.entries(input.customHeaders ?? {})) {
    const lowerKey = key.toLowerCase();
    if (keepsCustomHeader(lowerKey, options)) headers[lowerKey] = value;
  }
  return {
    metadata: extractMetadata(headers, { ...options, peerAddress: input.clientIp, trustProxy: false }),
    traceContext: parseTraceContext(headers),
  };
}

/**
 * Extract the client IP for a request (GHSA-p3qf-fcwm-35x4).
 *
 * `x-forwarded-for` and `x-real-ip` are claims made by whoever sent the request. Anything
 * that reaches the app directly can set them, so they are honoured ONLY when a reverse proxy
 * is declared trusted — via `FRONTMCP_TRUST_PROXY`, the same switch that already gates
 * `x-forwarded-proto`/`x-forwarded-host` in `getRequestBaseUrl`. Otherwise the socket peer is
 * the only honest answer.
 *
 * When a proxy IS trusted, the client is taken from the TRUSTED end of the chain:
 * `x-forwarded-for` is append-only, so a caller controls the left of the list and our own
 * proxies appended to the right. `FRONTMCP_TRUSTED_PROXY_DEPTH` (default 1) says how many
 * hops we appended; the entry just before them is the furthest one we can still vouch for.
 * Reading the leftmost entry, as this did, reads exactly the part the caller controls.
 *
 * The result is always validated as an IP, so a forged header cannot mint an arbitrary
 * rate-limit bucket or smuggle a delimiter into a key built from it.
 *
 * @param headers - HTTP headers object
 * @param options - Socket peer address and proxy-trust overrides
 * @returns Client IP address or undefined when none can be established
 */
export function extractClientIp(headers: Record<string, unknown>, options?: ClientIpOptions): string | undefined {
  const peerIp = normalizeIp(options?.peerAddress);
  const trustProxy = options?.trustProxy ?? isProxyTrusted();

  if (!trustProxy) {
    return peerIp;
  }

  const depth = normalizeDepth(options?.trustedProxyDepth);
  const forwarded = headerValues(headers['x-forwarded-for'])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (forwarded.length > 0) {
    // A chain SHORTER than the configured depth was not built by our proxies, so none of its
    // entries is vouched for. Return the peer rather than falling through — `x-real-ip` is
    // just as caller-settable, so consulting it here would hand back a value the caller chose
    // and undo the check above.
    if (forwarded.length < depth) return peerIp;

    // Count back past the hops our own proxies appended.
    return normalizeIp(forwarded[forwarded.length - depth]) ?? peerIp;
  }

  // No forwarded chain at all. `x-real-ip` is the single value a one-hop proxy (nginx and
  // friends) sets instead of a chain; beyond one hop there is no way to tell which hop set
  // it, so it is not usable as the trusted end.
  if (depth === 1) {
    const realIp = normalizeIp(headerValues(headers['x-real-ip'])[0]);
    if (realIp) return realIp;
  }

  return peerIp;
}
