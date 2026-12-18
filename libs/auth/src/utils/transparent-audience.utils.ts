// Whether a transparent server's token audience would follow the request's host among several (BC2-212).

/** What a transparent server's configuration says of the audience its tokens must name. */
export interface TransparentAudienceConfig {
  /** `auth.expectedAudience`. */
  expectedAudience?: string | readonly string[];
  /** `auth.audienceFromRequestHost`. */
  audienceFromRequestHost?: boolean;
  /** Whether `FRONTMCP_PUBLIC_URL` pins the server's URL. */
  publicUrlPinned: boolean;
  /** The hostnames, ports and loopback names left out, of the allowed hosts DNS-rebinding protection checks. */
  allowedHostnames: readonly string[];
}

/** The allowed hostnames a request could pick the token audience from: none once configuration sets the audience. */
export function requestChosenAudienceHosts(config: TransparentAudienceConfig): string[] {
  if (config.expectedAudience || config.audienceFromRequestHost || config.publicUrlPinned) {
    return [];
  }
  return [...new Set(config.allowedHostnames.filter((name) => name !== ''))];
}

/** The hostnames a transparent server refuses to start with: several a request could pick the audience from, else none. */
export function ambiguousAudienceHosts(config: TransparentAudienceConfig): string[] {
  const hosts = requestChosenAudienceHosts(config);
  return hosts.length > 1 ? hosts : [];
}
