/**
 * How a client authenticates at a token endpoint is chosen from its credential and the server's metadata, before a
 * request carries the credential; the request then has that one way and no other (RFC 6749 section 2.3, RFC 8414).
 */
import { exportJWK, generateKeyPair } from 'jose';

import { ClientAssertionKey } from '../client-assertion-key';
import {
  authenticateTokenRequest,
  chooseTokenRequestAuth,
  type TokenRequestAuth,
  type TokenRequestClient,
} from '../token-request-auth';

const withSecret: TokenRequestClient = { clientId: 'help-desk', clientSecret: 's3cret' };
let withKey: TokenRequestClient;

beforeAll(async () => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  withKey = { clientId: 'help-desk', clientKey: new ClientAssertionKey(await exportJWK(privateKey)) };
});

const listing = (methods?: string[], algorithms?: string[]) => ({
  token_endpoint_auth_methods_supported: methods,
  token_endpoint_auth_signing_alg_values_supported: algorithms,
});

async function requestOf(client: TokenRequestClient, auth: TokenRequestAuth & { issuer?: string }) {
  const headers: Record<string, string> = {};
  const body = new URLSearchParams();
  await authenticateTokenRequest({ headers, body }, client, auth);
  return { headers, body: Object.fromEntries(body) };
}

describe('chooseTokenRequestAuth', () => {
  it.each([
    [undefined, 'client_secret_basic'],
    [listing(), 'client_secret_basic'],
    [listing(['client_secret_post', 'client_secret_basic']), 'client_secret_basic'],
    [listing(['private_key_jwt', 'client_secret_post']), 'client_secret_post'],
  ])('sends a secret to a server with %j as %s', (metadata, method) => {
    expect(chooseTokenRequestAuth(withSecret, metadata)).toEqual({ method });
  });

  it('sends a secret the configured way, when the server lists it', () => {
    const client = { ...withSecret, tokenEndpointAuthMethod: 'client_secret_post' as const };
    const both = listing(['client_secret_basic', 'client_secret_post']);
    expect(chooseTokenRequestAuth(client, both)).toEqual({ method: 'client_secret_post' });
    expect(chooseTokenRequestAuth(client)).toEqual({ method: 'client_secret_post' });
    expect(() => chooseTokenRequestAuth(client, listing(['client_secret_basic']))).toThrow('client_secret_post');
  });

  it.each([[['private_key_jwt']], [['none']], [[]]])('has no way to send a secret to a server with %j', (methods) => {
    expect(() => chooseTokenRequestAuth(withSecret, listing(methods))).toThrow(
      'does not list client_secret_basic or client_secret_post',
    );
  });

  it('signs with an algorithm both have', () => {
    const metadata = listing(['client_secret_basic', 'private_key_jwt'], ['RS256', 'ES256', 'HS256', 'none']);
    expect(chooseTokenRequestAuth(withKey, metadata)).toEqual({
      method: 'private_key_jwt',
      signingAlgorithms: ['ES256'],
    });
    const signer = { clientId: 'help-desk', signClientAssertion: () => '' };
    expect(chooseTokenRequestAuth(signer, metadata).signingAlgorithms).toEqual(['RS256', 'ES256']);
  });

  it('has no way to sign for a server without the method or the algorithm', () => {
    expect(() => chooseTokenRequestAuth(withKey, listing(['client_secret_basic'], ['ES256']))).toThrow(
      'does not list private_key_jwt',
    );
    expect(() => chooseTokenRequestAuth(withKey, listing(['private_key_jwt'], ['RS256']))).toThrow(
      'does not list ES256',
    );
    expect(() => chooseTokenRequestAuth(withKey, listing(['private_key_jwt'], []))).toThrow('does not list ES256');
  });

  it('signs for a server that does not say it can check it only when the configuration says so', () => {
    const configured = { ...withKey, tokenEndpointAuthMethod: 'private_key_jwt' as const };
    for (const silent of [listing(), listing(['private_key_jwt']), listing(undefined, ['ES256'])]) {
      expect(() => chooseTokenRequestAuth(withKey, silent)).toThrow('set tokenEndpointAuthMethod to private_key_jwt');
      expect(chooseTokenRequestAuth(configured, silent).method).toBe('private_key_jwt');
    }
    expect(() => chooseTokenRequestAuth(configured, listing(['client_secret_basic']))).toThrow('private_key_jwt');
  });

  it('names a client without a credential only at a server that allows it, or does not say', () => {
    const client = { clientId: 'https://app.example/client.json' };
    expect(chooseTokenRequestAuth(client, listing(['none', 'private_key_jwt']))).toEqual({ method: 'none' });
    expect(chooseTokenRequestAuth(client, listing())).toEqual({ method: 'none' });
    expect(() => chooseTokenRequestAuth(client, listing(['private_key_jwt']))).toThrow('does not list none');
  });

  it('refuses two credentials, and a method that needs another one', () => {
    expect(() => chooseTokenRequestAuth({ ...withKey, clientSecret: 's3cret' })).toThrow('only one of');
    expect(() => chooseTokenRequestAuth({ ...withSecret, tokenEndpointAuthMethod: 'private_key_jwt' })).toThrow(
      'needs clientKey or signClientAssertion',
    );
    expect(() => chooseTokenRequestAuth({ ...withKey, tokenEndpointAuthMethod: 'client_secret_basic' })).toThrow(
      'needs clientSecret',
    );
  });
});

describe('authenticateTokenRequest', () => {
  it('sends a secret with HTTP Basic, both parts form-encoded', async () => {
    const client = { clientId: 'help:desk', clientSecret: 'a+b%c é' };
    const sent = await requestOf(client, { method: 'client_secret_basic' });

    expect(sent.body).toEqual({});
    const pair = atob((sent.headers['authorization'] ?? '').replace('Basic ', ''));
    expect(pair.split(':').map(decodeURIComponent)).toEqual(['help:desk', 'a+b%c é']);
  });

  it('sends a secret in the body, and no header, with client_secret_post', async () => {
    const sent = await requestOf(withSecret, { method: 'client_secret_post' });
    expect(sent).toEqual({ headers: {}, body: { client_id: 'help-desk', client_secret: 's3cret' } });
  });

  it('sends an assertion and nothing else with private_key_jwt', async () => {
    const sent = await requestOf(withKey, { method: 'private_key_jwt', issuer: 'https://as.example' });
    expect(sent.headers).toEqual({});
    expect(Object.keys(sent.body).sort()).toEqual(['client_assertion', 'client_assertion_type']);
  });

  it('sends the client id alone for a client without a credential', async () => {
    await expect(requestOf({ clientId: 'https://app.example/client.json' }, { method: 'none' })).resolves.toEqual({
      headers: {},
      body: { client_id: 'https://app.example/client.json' },
    });
  });

  it('signs nothing without an issuer to sign it for', async () => {
    await expect(requestOf(withKey, { method: 'private_key_jwt' })).rejects.toThrow('needs the issuer');
  });
});
