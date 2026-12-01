/**
 * `auth.clientCredentials` and the `dcr.clients` fields of a client that uses the `client_credentials` grant (#1574).
 * The schema checks the redirect URIs; the registry, which only the server loads, checks how such a client authenticates.
 */
import { DcrClientRegistry, type PreRegisteredClientInput } from '../../authorization/dcr-client.registry';
import { localAuthSchema } from '../orchestrated.schema';
import { localDcrClientSchema } from '../shared.schemas';

const key = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'agent-1' };

function issuesOf(client: Record<string, unknown>): string[] {
  const result = localDcrClientSchema.safeParse(client);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('client_credentials options', () => {
  it('is off by default', () => {
    expect(localAuthSchema.parse({ mode: 'local' }).clientCredentials).toBe(false);
  });

  it('accepts a confidential client that uses only client_credentials, with no redirect URIs', () => {
    const client = localDcrClientSchema.parse({
      clientId: 'reporting-agent',
      clientSecret: 'value',
      tokenEndpointAuthMethod: 'client_secret_basic',
      grantTypes: ['client_credentials'],
    });

    expect(client.redirectUris).toEqual([]);
  });

  it('accepts a private_key_jwt client with keys that uses only client_credentials', () => {
    expect(
      issuesOf({
        clientId: 'signing-agent',
        tokenEndpointAuthMethod: 'private_key_jwt',
        jwks: { keys: [key] },
        grantTypes: ['client_credentials'],
      }),
    ).toEqual([]);
  });

  it('still needs a redirect URI for the authorization_code grant', () => {
    expect(issuesOf({ clientId: 'dashboard' })).toEqual(['At least one redirect_uri is required']);
  });

  it.each([
    ['a public client that lists client_credentials', { grantTypes: ['client_credentials'] }, /must authenticate/],
    [
      'a private_key_jwt client without keys',
      { tokenEndpointAuthMethod: 'private_key_jwt', grantTypes: ['client_credentials'] },
      /needs jwks/,
    ],
    [
      'a private_key_jwt client with the authorization_code grant',
      { tokenEndpointAuthMethod: 'private_key_jwt', jwks: { keys: [key] }, redirectUris: ['http://127.0.0.1:5555/cb'] },
      /needs jwks/,
    ],
  ])('refuses %s when the registry seeds it', (_label, fields, message) => {
    const clients = [{ clientId: 'agent', ...fields } as PreRegisteredClientInput];

    expect(() => new DcrClientRegistry({ clients })).toThrow(message);
  });
});
