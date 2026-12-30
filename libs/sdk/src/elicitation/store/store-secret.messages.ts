import { getRuntimeContext } from '@frontmcp/utils';

import { isCloudflareStorage } from '../../storage/cloudflare-storage';

/** How to set the secret a store encrypts its records with. */
function secretRemedy(storeType: string): string {
  const command = isCloudflareStorage(storeType) ? 'wrangler secret put MCP_SESSION_SECRET' : 'openssl rand -hex 32';
  const ofTheFile = storeType === 'sqlite' ? ', or sqlite.encryption.secret' : '';
  return `set the secret MCP_SESSION_SECRET (or MCP_ELICITATION_SECRET), such as with ${command}${ofTheFile}`;
}

/** Why this SQLite file needs a secret: one that only the server's own user can reach needs none. */
function whoReachesIt(storeType: string): string {
  if (storeType !== 'sqlite') return '';
  return getRuntimeContext().os === 'win32'
    ? ', as on Windows the server cannot tell whether other users can read or replace its file'
    : ', as other users can read or replace its file, or write in its folder';
}

/** Why production refuses a store without a secret. */
export function storeNeedsSecret(storeType: string, records: string): string {
  return `the ${storeType} store needs a secret in production, which encrypts the ${records} in it${whoReachesIt(storeType)}: ${secretRemedy(storeType)}`;
}

/** What development warns about such a store. */
export function storeKeepsPlainRecords(storeType: string, records: string): string {
  return (
    `the ${storeType} store keeps ${records} unencrypted${whoReachesIt(storeType)}, and without a secret the server does not start in ` +
    `production: ${secretRemedy(storeType)}`
  );
}
