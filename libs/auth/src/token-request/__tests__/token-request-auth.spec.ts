/** `authenticateTokenRequest` puts one way of client authentication in a token request (RFC 6749 section 2.3). */
import { exportJWK, generateKeyPair } from 'jose';

import { ClientAssertionKey } from '../client-assertion-key';
import {
  authenticateTokenRequest,
  takesSecretInBody,
  type TokenRequestClient,
  type TokenRequestServer,
} from '../token-request-auth';

async function requestOf(client: TokenRequestClient, server?: TokenRequestServer) {
  const headers: Record<string, string> = {};
  const body = new URLSearchParams();
  await authenticateTokenRequest({ headers, body }, client, server);
  return { headers, body: Object.fromEntries(body) };
}

async function clientKey() {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  return new ClientAssertionKey(await exportJWK(privateKey));
}

describe('authenticateTokenRequest', () => {
  it('sends a secret with HTTP Basic, both parts form-encoded', async () => {
    const sent = await requestOf({ clientId: 'help:desk', clientSecret: 'a+b%c é' });

    expect(sent.body).toEqual({});
    const pair = atob((sent.headers['authorization'] ?? '').replace('Basic ', ''));
    expect(pair.split(':').map(decodeURIComponent)).toEqual(['help:desk', 'a+b%c é']);
  });

  it('sends a secret in the body to a server that takes it only there', async () => {
    const sent = await requestOf({ clientId: 'help-desk', clientSecret: 's3cret' }, { secretInBody: true });

    expect(sent).toEqual({ headers: {}, body: { client_id: 'help-desk', client_secret: 's3cret' } });
  });

  it('sends an assertion and nothing else for a key', async () => {
    const sent = await requestOf(
      { clientId: 'help-desk', clientKey: await clientKey() },
      { issuer: 'https://as.example' },
    );

    expect(sent.headers).toEqual({});
    expect(Object.keys(sent.body).sort()).toEqual(['client_assertion', 'client_assertion_type']);
  });

  it('sends the client id alone for a client without a secret or a key', async () => {
    await expect(requestOf({ clientId: 'https://app.example/client.json' })).resolves.toEqual({
      headers: {},
      body: { client_id: 'https://app.example/client.json' },
    });
  });

  it('refuses a key without an issuer, and a key beside a secret', async () => {
    const key = await clientKey();

    await expect(requestOf({ clientId: 'help-desk', clientKey: key })).rejects.toThrow('clientKey needs the issuer');
    const both = { clientId: 'help-desk', clientSecret: 's3cret', clientKey: key };
    await expect(requestOf(both, { issuer: 'https://as.example' })).rejects.toThrow('not with both');
  });

  it('reads from the metadata where a secret goes', () => {
    const listing = (...methods: string[]) => ({ token_endpoint_auth_methods_supported: methods });

    expect(takesSecretInBody(undefined)).toBe(false);
    expect(takesSecretInBody({})).toBe(false);
    expect(takesSecretInBody(listing('client_secret_basic', 'client_secret_post'))).toBe(false);
    expect(takesSecretInBody(listing('client_secret_post'))).toBe(true);
    expect(takesSecretInBody(listing('private_key_jwt'))).toBe(false);
  });
});
