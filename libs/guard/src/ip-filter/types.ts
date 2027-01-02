/**
 * IP Filter Types
 */

/**
 * IP filtering configuration.
 */
export interface IpFilterConfig {
  /** IP addresses or CIDR ranges to allow. Refuses no other address unless `defaultAction` is `'deny'`. */
  allowList?: string[];
  /** IP addresses or CIDR ranges to always block. */
  denyList?: string[];
  /** Default action when IP matches neither list, or no client IP is known and there is no deny list. @default 'allow' */
  defaultAction?: 'allow' | 'deny';
  /** Read the client IP from X-Forwarded-For behind `trustedProxyDepth` proxies; `false` leaves it to `FRONTMCP_TRUST_PROXY`. @default false */
  trustProxy?: boolean;
  /** Proxies in front of the server that append to X-Forwarded-For; read when `trustProxy` is true. @default 1 */
  trustedProxyDepth?: number;
}

/** What is known of a peer besides its address. */
export interface IpFilterPeer {
  /** The peer is a process of this machine on a Unix domain socket: it has no address, and no rule names it. */
  unixSocket?: boolean;
}

/**
 * Result of an IP filter check.
 */
export interface IpFilterResult {
  /** Whether the request is allowed to proceed. */
  allowed: boolean;
  /** Reason for the decision; `unknown-address`: there is a deny list, and no address to check it against. */
  reason?: 'allowlisted' | 'denylisted' | 'default' | 'unknown-address';
  /** The specific rule that matched (IP or CIDR). */
  matchedRule?: string;
}
