import { localAuthSchema, remoteAuthSchema } from '../../options/orchestrated.schema';
import { mayNameTokenEndpoint, TOKEN_ENDPOINT_AUDIENCE_CLIENTS } from '../token-endpoint-audience-clients';

describe('mayNameTokenEndpoint', () => {
  const byDefault = (clientId: string) => mayNameTokenEndpoint(clientId, TOKEN_ENDPOINT_AUDIENCE_CLIENTS, false);

  it.each([
    'https://chatgpt.com/oauth/client.json',
    'https://chatgpt.com/oauth/cb_81/client.json',
    'https://chatgpt.com/oauth/ema/client.json',
    'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client',
  ])('admits %s by default', (clientId) => {
    expect(byDefault(clientId)).toBe(true);
  });

  it.each([
    'https://client.example.com/oauth/client.json',
    'https://chatgpt.com/oauth/',
    'https://chatgpt.com/oauth',
    'https://chatgpt.com/oauth-other/client.json',
    'https://chatgpt.com/other/oauth/client.json',
    'https://chatgpt.com/oauth/client.json?next=1',
    'https://chatgpt.com/oauth/client.json#key',
    'http://chatgpt.com/oauth/client.json',
    'https://chatgpt.com:8443/oauth/client.json',
    'https://claude.ai/oauth/mcp-oauth-client-metadata',
    'chatgpt.com/oauth/client.json',
    'client.json',
    '',
  ])('does not admit %j', (clientId) => {
    expect(byDefault(clientId)).toBe(false);
  });

  it('admits an exact client id of the list, and nothing with an empty list', () => {
    expect(mayNameTokenEndpoint('my-client', ['my-client'], false)).toBe(true);
    expect(mayNameTokenEndpoint('my-client-2', ['my-client'], false)).toBe(false);
    expect(mayNameTokenEndpoint('https://chatgpt.com/oauth/client.json', [], false)).toBe(false);
  });

  it('admits a client the server registered only by its exact id', () => {
    const clientId = 'https://chatgpt.com/oauth/client.json';

    expect(mayNameTokenEndpoint(clientId, TOKEN_ENDPOINT_AUDIENCE_CLIENTS, true)).toBe(false);
    expect(mayNameTokenEndpoint(clientId, [...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, clientId], true)).toBe(true);
    expect(mayNameTokenEndpoint('https://client.example/oauth/', ['https://client.example/oauth/'], true)).toBe(true);
  });
});

describe('auth.clientAssertions.tokenEndpointAudienceClients', () => {
  const issuesOf = (tokenEndpointAudienceClients: unknown) => {
    const result = localAuthSchema.safeParse({ mode: 'local', clientAssertions: { tokenEndpointAudienceClients } });
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it('takes client ids, URLs that end in a slash, the default list with more, and none', () => {
    expect(issuesOf([...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'my-client', 'http://localhost:4000/clients/'])).toEqual([]);
    expect(issuesOf([])).toEqual([]);
  });

  it('is an option of remote mode too', () => {
    const clientAssertions = { tokenEndpointAudienceClients: ['my-client'] };
    const parsed = remoteAuthSchema.parse({ mode: 'remote', provider: 'https://idp.example.com', clientAssertions });

    expect(parsed.clientAssertions).toEqual(clientAssertions);
  });

  it.each([
    '',
    ' my-client',
    'clients/',
    'https://client.example.com/a/../b/',
    'https://user@client.example.com/',
    'https://client.example.com/%2f/',
    'https://CLIENT.example.com/',
    'ftp://client.example.com/',
  ])('refuses the entry %j and names the option', (entry) => {
    expect(issuesOf([entry])).toEqual([
      expect.stringContaining('auth.clientAssertions.tokenEndpointAudienceClients: '),
    ]);
  });
});
