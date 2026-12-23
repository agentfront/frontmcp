import { IpFilter, isIpRule } from '@frontmcp/guard';
import { classifyIpAddress, type SpecialPurposeIpRange } from '@frontmcp/utils';

import type { FetchEgressOptionsInterface } from '../../common/types/options/outbound-fetch';

/** What a host is before any connection: refused, allowed as it is, or to be judged by the addresses it resolves to. */
export type HostVerdict = { kind: 'refused'; reason: string } | { kind: 'allowed' } | { kind: 'resolve' };

const PRIVATE_RANGES = new Set<SpecialPurposeIpRange>(['loopback', 'private', 'carrier-grade-nat', 'site-local']);
const ALLOW_ENTRY_ONLY_RANGES = new Set<SpecialPurposeIpRange>(['link-local', 'cloud-metadata']);
const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'metadata.aws.com',
  'instance-data',
  'instance-data.ec2.internal',
]);

function normalizedHost(hostname: string): string {
  const host = withoutBrackets(hostname.toLowerCase());
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function withoutBrackets(entry: string): string {
  return entry.replace(/^\[|\]$/g, '');
}

function isAddressEntry(entry: string): boolean {
  return isIpRule(withoutBrackets(entry));
}

function hostEntryMatches(entry: string, host: string): boolean {
  const pattern = normalizedHost(entry);
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** The `fetch.egress` rules, compiled once per server. */
export class EgressPolicy {
  private readonly allowPrivate: boolean;
  private readonly allowedHosts: string[];
  private readonly deniedHosts: string[];
  private readonly addressRules: IpFilter;
  private readonly deniesAddresses: boolean;
  /** `fetch.egress.strict`: a host judged by its DNS answer is reached only over a connection pinned to it. */
  readonly strict: boolean;

  constructor(options: FetchEgressOptionsInterface = {}) {
    this.strict = options.strict === true;
    const allow = options.allow ?? [];
    const deny = options.deny ?? [];
    this.allowPrivate = options.allowPrivate === true;
    this.allowedHosts = allow.filter((entry) => !isAddressEntry(entry));
    this.deniedHosts = deny.filter((entry) => !isAddressEntry(entry));
    this.addressRules = new IpFilter({
      allowList: allow.filter(isAddressEntry).map(withoutBrackets),
      denyList: deny.filter(isAddressEntry).map(withoutBrackets),
      defaultAction: 'allow',
    });
    this.deniesAddresses = deny.some(isAddressEntry);
  }

  /** The verdict on a URL's host from its name alone, or from its address when it is an IP literal. */
  hostVerdict(hostname: string): HostVerdict {
    const host = normalizedHost(hostname);
    const deniedBy = this.deniedHosts.find((entry) => hostEntryMatches(entry, host));
    if (deniedBy) return { kind: 'refused', reason: `fetch.egress.deny lists ${deniedBy}` };
    if (this.isAllowListed(host)) return this.reachable();
    if (classifyIpAddress(host)) {
      const why = this.addressRefusal(host);
      return why ? { kind: 'refused', reason: `${host} is ${why}` } : { kind: 'allowed' };
    }
    if (METADATA_HOSTNAMES.has(host)) {
      return {
        kind: 'refused',
        reason: `${host} is a cloud metadata service; only a fetch.egress.allow entry reaches it`,
      };
    }
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return this.allowPrivate
        ? this.reachable()
        : {
            kind: 'refused',
            reason: `${host} is loopback; set fetch.egress.allowPrivate or list it in fetch.egress.allow`,
          };
    }
    return { kind: 'resolve' };
  }

  /**
   * Why a host whose DNS answer holds a refused address is refused, or undefined when every address is allowed. For a
   * host an `allow` entry names, only the `deny` entries apply.
   */
  addressesRefusal(hostname: string, addresses: ReadonlyArray<{ address: string }>): string | undefined {
    const host = normalizedHost(hostname);
    const listed = this.isAllowListed(host);
    for (const { address } of addresses) {
      const why = listed ? this.denyEntryRefusal(address) : this.addressRefusal(address);
      if (why) return `${host} resolves to ${address}, ${why}`;
    }
    return undefined;
  }

  private isAllowListed(host: string): boolean {
    return this.allowedHosts.some((entry) => hostEntryMatches(entry, host));
  }

  /** An allowed name is still resolved while a `deny` entry lists addresses, since that entry wins over it. */
  private reachable(): HostVerdict {
    return this.deniesAddresses ? { kind: 'resolve' } : { kind: 'allowed' };
  }

  /** A `deny` entry of an IPv4 address applies to every IPv6 address that carries it, as NAT64 and 6to4 write one. */
  private denyEntryRefusal(address: string): string | undefined {
    const carried = classifyIpAddress(address)?.embeddedIpv4;
    const listed = [address, carried ?? address]
      .map((form) => this.addressRules.check(form))
      .find(({ reason }) => reason === 'denylisted');
    return listed && `listed in fetch.egress.deny (${listed.matchedRule})`;
  }

  private addressRefusal(address: string): string | undefined {
    const denied = this.denyEntryRefusal(address);
    if (denied) return denied;
    if (this.addressRules.check(address).reason === 'allowlisted') return undefined;
    const classification = classifyIpAddress(address);
    if (!classification || classification.range === 'public') return undefined;
    const { range } = classification;
    if (PRIVATE_RANGES.has(range)) {
      if (this.allowPrivate) return undefined;
      return `a ${range} address; set fetch.egress.allowPrivate or list it in fetch.egress.allow`;
    }
    const where = ALLOW_ENTRY_ONLY_RANGES.has(range) ? ', where cloud metadata services answer' : '';
    return `a ${range} address${where}; only a fetch.egress.allow entry reaches it`;
  }
}
