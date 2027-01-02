// common/types/options/outbound-fetch/interfaces.ts
// Explicit TypeScript interfaces for outbound `this.fetch()` configuration

/**
 * Controls what `this.fetch()` adds to requests a tool, resource or prompt sends upstream.
 *
 * The MCP authorization spec forbids passing the token a client sent to this server on to
 * other services, so the caller's token and its `x-frontmcp-*` headers are only sent to
 * the origins listed here.
 */
export interface OutboundFetchOptionsInterface {
  /**
   * Origins (for example `https://api.internal.example`) that may receive the caller's
   * MCP access token as `Authorization: Bearer …`. List only services that accept this
   * server's own tokens. Use `credentials: { provider }` for any other upstream.
   * @default []
   */
  forwardCallerTokenTo?: string[];

  /**
   * Origins that may receive the incoming request's `x-frontmcp-*` headers.
   * @default []
   */
  forwardCustomHeadersTo?: string[];

  /**
   * Add `traceparent` and `x-request-id` to outgoing requests.
   * @default true
   */
  autoInjectTracingHeaders?: boolean;

  /**
   * Timeout in milliseconds for requests that do not pass their own `signal`.
   * @default 30000
   */
  requestTimeout?: number;

  /**
   * Where `this.fetch()`, and the request for a skill's `instructions: { url }`, may connect. By default it refuses loopback, private, link-local and cloud metadata
   * addresses, checked after DNS on each redirect hop, and connects to the address it checked. Where `fetch` goes
   * through a proxy dispatcher, or a request passes its own `dispatcher`, each hop is checked before it is sent and the
   * connection resolves the name again, unless `egress.strict` refuses such a request.
   */
  egress?: FetchEgressOptionsInterface;
}

/**
 * The destinations `this.fetch()` may reach. A `deny` entry wins over an `allow` entry, which wins over the defaults:
 * a `deny` address or CIDR refuses a host an `allow` entry names when its DNS answer holds that address.
 * An entry is a host (`api.internal`, or `*.internal` for its subdomains), an IP address or a CIDR (`10.0.0.0/8`);
 * startup refuses any other, such as a URL, a host with a port or a netmask.
 */
export interface FetchEgressOptionsInterface {
  /**
   * Reach loopback, private (RFC 1918, IPv6 unique local) and carrier-grade NAT addresses. Link-local and cloud
   * metadata addresses stay refused unless an `allow` entry names them.
   * @default false
   */
  allowPrivate?: boolean;

  /**
   * Destinations reached whatever their address, except an address a `deny` entry lists. A host listed here is
   * resolved only while `deny` lists an address or CIDR. @default []
   */
  allow?: string[];

  /**
   * Destinations always refused, over `allow` and `allowPrivate`. An address or CIDR entry also refuses a host whose DNS
   * answer holds it. @default []
   */
  deny?: string[];

  /**
   * Refuse a request whose connection cannot be pinned to the addresses that were checked: through a proxy dispatcher
   * (`setGlobalDispatcher`, `NODE_USE_ENV_PROXY`), with a request's own `dispatcher`, or on a runtime without DNS
   * (edge, browser). A host an `allow` entry names, or an IP literal, is checked without DNS and still reached.
   * @default false
   */
  strict?: boolean;
}
