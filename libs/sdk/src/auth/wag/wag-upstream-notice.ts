import { WAG_GRANT_PROFILE } from '@frontmcp/auth';

/**
 * The info line a transparent server logs once, when its upstream authorization server's metadata lists the WAG
 * profile.
 * @experimental
 */
export const WAG_UPSTREAM_NOTICE =
  `The upstream authorization server lists ${WAG_GRANT_PROFILE}, so workloads can redeem Workload Authorization ` +
  'Grants there for tokens this server accepts. Those tokens are person principals here unless auth.principal ' +
  'marks them machines from a claim the upstream sets itself. WAG support is experimental ' +
  '(draft-carleton-workload-authz-grant-02)';

/**
 * Whether authorization server metadata lists the Workload Authorization Grant profile in
 * `authorization_grant_profiles_supported`.
 * @experimental
 */
export function listsWagProfile(metadata: Readonly<Record<string, unknown>>): boolean {
  const profiles = metadata['authorization_grant_profiles_supported'];
  return Array.isArray(profiles) && profiles.includes(WAG_GRANT_PROFILE);
}

/**
 * A metadata observer that calls `log` with {@link WAG_UPSTREAM_NOTICE} the first time a document lists the WAG
 * profile, and never again.
 * @experimental
 */
export function wagUpstreamNotice(
  log: (message: string) => void,
): (metadata: Readonly<Record<string, unknown>>) => void {
  let logged = false;
  return (metadata) => {
    if (logged || !listsWagProfile(metadata)) return;
    logged = true;
    log(WAG_UPSTREAM_NOTICE);
  };
}
