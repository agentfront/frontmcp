// Which clients may name the token endpoint instead of the issuer in a client assertion (`auth.clientAssertions`).

/**
 * The clients whose assertions may have this server's token endpoint as their only audience, unless
 * `auth.clientAssertions.tokenEndpointAudienceClients` replaces them. RFC 10070 §4 asks every client for the issuer.
 */
export const TOKEN_ENDPOINT_AUDIENCE_CLIENTS: readonly string[] = [
  // ChatGPT, whose documentation says so: https://developers.openai.com/plugins/build/managed-authorization
  'https://chatgpt.com/oauth/',
  // Claude, whose documentation does not say which audience its assertions have
  'https://claude.ai/oauth/mcp-oauth-client-metadata/',
];

/**
 * Whether `clients` lists a client: by its exact id, or, unless the server registered it (`dcr.clients`), by a URL
 * ending in `/` that its own is below.
 */
export function mayNameTokenEndpoint(clientId: string, clients: readonly string[], isRegistered: boolean): boolean {
  return clients.some((listed) =>
    listed.endsWith('/') ? !isRegistered && isBelow(clientId, listed) : listed === clientId,
  );
}

/** Why an entry of the list is refused, or undefined. */
export function tokenEndpointAudienceClientProblem(entry: string): string | undefined {
  if (entry.trim() === '' || entry.trim() !== entry) return 'a client id must not be blank or have spaces around it';
  if (!entry.endsWith('/') || plainUrl(entry)) return undefined;
  return `'${entry}' ends in "/", so it must be an http(s) URL without a user, a query, dot segments or encoded slashes`;
}

function isBelow(clientId: string, folderUrl: string): boolean {
  const folder = plainUrl(folderUrl);
  const client = plainUrl(clientId);
  if (!folder || !client || client.origin !== folder.origin) return false;
  return client.pathname.startsWith(folder.pathname) && client.pathname !== folder.pathname;
}

/** An http(s) URL that is written as it is parsed, with nothing beside its origin and path. */
function plainUrl(value: string): URL | undefined {
  if (!URL.canParse(value) || /[?#]|%2f|%5c/i.test(value)) return undefined;
  const url = new URL(value);
  const isWeb = url.protocol === 'https:' || url.protocol === 'http:';
  return isWeb && url.href === value && !url.username && !url.password ? url : undefined;
}
