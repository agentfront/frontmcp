/** The audience the multi-provider server at `baseUrl` signs into its tickets: its issuer, its path and its name. */
export function ticketAudienceOf(baseUrl: string): string {
  return JSON.stringify([baseUrl, '', 'Demo Multi-Provider Orchestrated Auth']);
}
