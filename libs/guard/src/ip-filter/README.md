# ip-filter

IP address filtering with CIDR notation support for both IPv4 and IPv6.

## How It Works

The `IpFilter` class parses allow and deny lists at construction time into an internal representation using bigint arithmetic. Each CIDR rule (e.g., `10.0.0.0/8` or `2001:db8::/32`) is parsed into a base address and a bitmask. Plain IP addresses without a prefix length are treated as `/32` (IPv4) or `/128` (IPv6).

When `check(clientIp)` is called:

1. Parse the client IP to a bigint value. A missing IP (`check(undefined)`) or one that does not parse is blocked while there is a deny list, whose rules cannot be applied to it (`reason: 'unknown-address'`). Without a deny list it gets `defaultAction`, and so does a client on a Unix socket, which has no address (`check(undefined, { unixSocket: true })`).
2. Check the **deny list first** -- if the IP matches any deny rule, it is blocked immediately (`reason: 'denylisted'`).
3. Check the **allow list** -- if configured and the IP matches, it is allowed (`reason: 'allowlisted'`).
4. If neither list matches, apply `defaultAction` (`'allow'` or `'deny'`). With `defaultAction: 'deny'`, a request whose IP is unknown is rejected.

This means the deny list always takes precedence over the allow list.

## Supported Formats

- IPv4: `192.168.1.1`, `10.0.0.0/8`
- IPv6: `2001:db8::1`, `fe80::/10`
- IPv4-mapped IPv6: `::ffff:192.168.1.1` and `::ffff:c0a8:101` are the IPv4 address `192.168.1.1`, so they match IPv4 rules (a dual-stack Node socket reports IPv4 clients this way). A rule written in mapped form (`::ffff:10.0.0.0/104`) is the IPv4 rule `10.0.0.0/8`.
- Zone ids (`fe80::1%eth0`) are ignored for matching.
- Invalid or unparseable IPs are blocked while there is a deny list, and fall back to the `defaultAction` without one.
- A rule in another form, such as a netmask (`10.0.0.0/255.0.0.0`) or a wildcard (`10.0.0.*`), matches nothing. `ipFilterConfigSchema`, which reads the `ipFilter` of a server's config, refuses it; `isIpRule(text)` tells whether a rule can be read.

## Exports

- `IpFilter` -- the filter class
- `isIpRule` -- whether a text is an address or CIDR range a rule can hold
- `IpFilterConfig` -- configuration type (`allowList`, `denyList`, `defaultAction`; `trustProxy: true` makes the SDK read the client IP from `X-Forwarded-For`, counting back `trustedProxyDepth` hops, as `FRONTMCP_TRUST_PROXY` / `FRONTMCP_TRUSTED_PROXY_DEPTH` do)
- `IpFilterPeer` -- what is known of a client besides its address (`unixSocket`)
- `IpFilterResult` -- result type (`allowed`, `reason`, `matchedRule`)

## Usage

```typescript
import { IpFilter } from '@frontmcp/guard';

const filter = new IpFilter({
  allowList: ['192.168.0.0/16', '10.10.0.0/24'],
  denyList: ['192.168.1.100'],
  defaultAction: 'deny',
});

filter.check('192.168.2.50');
// { allowed: true, reason: 'allowlisted', matchedRule: '192.168.0.0/16' }

filter.check('192.168.1.100');
// { allowed: false, reason: 'denylisted', matchedRule: '192.168.1.100' }

filter.check('8.8.8.8');
// { allowed: false, reason: 'default' }

// Quick check for allow-list membership (useful for rate-limit bypass)
filter.isAllowListed('10.10.0.5'); // true
```

## No External Dependencies

This module is pure computation -- no storage adapter or external libraries required.
