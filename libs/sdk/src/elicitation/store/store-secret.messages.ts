import { isCloudflareStorage } from '../../storage/cloudflare-storage';

/** How to set the secret a store encrypts its records with. */
function secretRemedy(storeType: string): string {
  const command = isCloudflareStorage(storeType) ? 'wrangler secret put MCP_SESSION_SECRET' : 'openssl rand -hex 32';
  return `set the secret MCP_SESSION_SECRET (or MCP_ELICITATION_SECRET), such as with ${command}`;
}

/** Why production refuses a store without a secret. */
export function storeNeedsSecret(storeType: string, records: string): string {
  return `the ${storeType} store needs a secret in production, which encrypts the ${records} in it: ${secretRemedy(storeType)}`;
}

/** What development warns about such a store. */
export function storeKeepsPlainRecords(storeType: string, records: string): string {
  return (
    `the ${storeType} store keeps ${records} unencrypted, and without a secret the server does not start in ` +
    `production: ${secretRemedy(storeType)}`
  );
}
