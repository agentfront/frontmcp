/**
 * JwksService hands each metadata document it fetches while looking for a provider's keys to `onProviderMetadata`.
 */
import { exportJWK, generateKeyPair, type JWK } from 'jose';

import { JwksService } from '../jwks.service';

// A loopback issuer outside production skips the address check, so every request goes to the mocked `fetch`
const ISSUER = 'http://127.0.0.1:4555';
const KEYS_URL = `${ISSUER}/keys`;
const AS_METADATA_URL = `${ISSUER}/.well-known/oauth-authorization-server`;
const OPENID_URL = `${ISSUER}/.well-known/openid-configuration`;

describe('JwksService — onProviderMetadata', () => {
  let jwk: JWK;
  let mockFetch: jest.SpyInstance;
  let documents: Record<string, unknown>;

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    documents = {
      [AS_METADATA_URL]: { issuer: ISSUER, jwks_uri: KEYS_URL, grant_types_supported: ['authorization_code'] },
      [KEYS_URL]: { keys: [jwk] },
    };
    mockFetch = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const body = documents[String(input)];
      return body ? Response.json(body) : new Response('not found', { status: 404 });
    });
  });

  afterEach(() => {
    mockFetch.mockRestore();
  });

  it('gets the authorization server metadata it fetched, with the provider id', async () => {
    const seen: Array<[Readonly<Record<string, unknown>>, string]> = [];
    const service = new JwksService({
      onProviderMetadata: (metadata, providerId) => seen.push([metadata, providerId]),
    });

    await service.getJwksForProvider({ id: 'upstream', issuerUrl: ISSUER });

    expect(seen).toEqual([[documents[AS_METADATA_URL], 'upstream']]);
  });

  it('gets the OpenID configuration too when the authorization server metadata names no key set', async () => {
    documents[AS_METADATA_URL] = { issuer: ISSUER };
    documents[OPENID_URL] = { issuer: ISSUER, jwks_uri: KEYS_URL };
    const seen: unknown[] = [];
    const service = new JwksService({ onProviderMetadata: (metadata) => seen.push(metadata) });

    await service.getJwksForProvider({ id: 'upstream', issuerUrl: ISSUER });

    expect(seen).toEqual([{ issuer: ISSUER }, { issuer: ISSUER, jwks_uri: KEYS_URL }]);
  });

  it('is not called when the keys are found at <issuer>/.well-known/jwks.json, which needs no metadata', async () => {
    documents = { [`${ISSUER}/.well-known/jwks.json`]: { keys: [jwk] } };
    const onProviderMetadata = jest.fn();
    const service = new JwksService({ onProviderMetadata });

    await service.getJwksForProvider({ id: 'upstream', issuerUrl: ISSUER });

    expect(onProviderMetadata).not.toHaveBeenCalled();
  });

  it('is not called for a metadata body that is not a JSON object', async () => {
    documents[AS_METADATA_URL] = ['not', 'metadata'];
    const onProviderMetadata = jest.fn();
    const service = new JwksService({ onProviderMetadata });

    await service.getJwksForProvider({ id: 'upstream', issuerUrl: ISSUER });

    expect(onProviderMetadata).not.toHaveBeenCalled();
  });

  it('still finds the keys when the callback throws', async () => {
    const service = new JwksService({
      onProviderMetadata: () => {
        throw new Error('observer failed');
      },
    });

    const jwks = await service.getJwksForProvider({ id: 'upstream', issuerUrl: ISSUER });

    expect(jwks?.keys).toEqual([jwk]);
  });

  it('makes no request when it is constructed', () => {
    new JwksService({ onProviderMetadata: jest.fn() });

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
