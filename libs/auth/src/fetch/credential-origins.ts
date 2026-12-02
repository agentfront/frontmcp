/**
 * Where an `authProviders` credential may go: the `origins` its provider lists. Loaded only for a provider that lists
 * them.
 */

/** Thrown when a provider's `origins` do not list the origin a request with its credential goes to. */
export class CredentialOriginNotAllowedError extends Error {
  constructor(providerName: string, origin: string) {
    super(
      `fetch(): the credential of auth provider "${providerName}" is not sent to ${origin}: ` +
        `add it to the provider's origins to allow it`,
    );
    this.name = 'CredentialOriginNotAllowedError';
  }
}

/**
 * Whether a provider whose `origins` are given may send its credential to `url`. An entry is an exact origin
 * (`https://api.example.com`) or names every subdomain of a host (`https://*.example.com`). A loopback, private or
 * link-local address is allowed only when an entry names its exact origin.
 */
export function isCredentialOriginAllowed(url: string, origins: readonly string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (origins.includes(target.origin)) return true;
  if (isLocalHost(target.hostname)) return false;
  return origins.some((origin) => {
    const match = /^([a-z][a-z0-9+.-]*:)\/\/\*\.(.+)$/i.exec(origin);
    return match !== null && target.protocol === match[1].toLowerCase() && target.host.endsWith(`.${match[2]}`);
  });
}

/** A loopback, private or link-local host: `localhost`, or an IPv4 or IPv6 address in those ranges. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') return true;
  if (host.startsWith('::ffff:') && !host.includes('.')) return true;
  if (/^(fc|fd|fe[89ab])[0-9a-f]*:/.test(host)) return true;
  const ipv4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!ipv4) return false;
  const [first, second] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

/** Refuse to send a provider's credential to `url` when its `origins` do not allow it. */
export function assertCredentialOrigin(providerName: string, url: string, origins: readonly string[]): void {
  if (!isCredentialOriginAllowed(url, origins))
    throw new CredentialOriginNotAllowedError(providerName, originOrUrl(url));
}

function originOrUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'an invalid URL';
  }
}
