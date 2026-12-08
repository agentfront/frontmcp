import { IpFilter } from '@frontmcp/guard';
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
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function isAddressEntry(entry: string): boolean {
  return classifyIpAddress(entry.split('/')[0].replace(/^\[|\]$/g, '')) !== undefined;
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

  constructor(options: FetchEgressOptionsInterface = {}) {
    const allow = options.allow ?? [];
    const deny = options.deny ?? [];
    this.allowPrivate = options.allowPrivate === true;
    this.allowedHosts = allow.filter((entry) => !isAddressEntry(entry));
    this.deniedHosts = deny.filter((entry) => !isAddressEntry(entry));
    this.addressRules = new IpFilter({
      allowList: allow.filter(isAddressEntry).map((entry) => entry.replace(/^\[|\]$/g, '')),
      denyList: deny.filter(isAddressEntry).map((entry) => entry.replace(/^\[|\]$/g, '')),
      defaultAction: 'allow',
    });
  }

  /** The verdict on a URL's host from its name alone, or from its address when it is an IP literal. */
  hostVerdict(hostname: string): HostVerdict {
    const host = normalizedHost(hostname);
    const deniedBy = this.deniedHosts.find((entry) => hostEntryMatches(entry, host));
    if (deniedBy) return { kind: 'refused', reason: `fetch.egress.deny lists ${deniedBy}` };
    if (this.allowedHosts.some((entry) => hostEntryMatches(entry, host))) return { kind: 'allowed' };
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
        ? { kind: 'allowed' }
        : {
            kind: 'refused',
            reason: `${host} is loopback; set fetch.egress.allowPrivate or list it in fetch.egress.allow`,
          };
    }
    return { kind: 'resolve' };
  }

  /** Why a host whose DNS answer holds a refused address is refused, or undefined when every address is allowed. */
  addressesRefusal(hostname: string, addresses: ReadonlyArray<{ address: string }>): string | undefined {
    for (const { address } of addresses) {
      const why = this.addressRefusal(address);
      if (why) return `${normalizedHost(hostname)} resolves to ${address}, ${why}`;
    }
    return undefined;
  }

  private addressRefusal(address: string): string | undefined {
    const listed = this.addressRules.check(address);
    if (listed.reason === 'denylisted') return `listed in fetch.egress.deny (${listed.matchedRule})`;
    if (listed.reason === 'allowlisted') return undefined;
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
