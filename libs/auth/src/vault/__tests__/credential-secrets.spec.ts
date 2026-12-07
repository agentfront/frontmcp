import { inspect } from 'node:util';

import type { Credential } from '../../session';
import {
  credentialSecretsOf,
  MIN_REDACTED_SECRET_LENGTH,
  REDACTED_CREDENTIAL_VALUE,
  redactedCredential,
  withRedactedSerialization,
} from '../credential-secrets';

const ACCESS = 'access-placeholder-1';
const REFRESH = 'refresh-placeholder-2';
const PASSWORD = 'password-placeholder';

const oauth: Credential = {
  type: 'oauth',
  accessToken: ACCESS,
  refreshToken: REFRESH,
  tokenType: 'Bearer',
  scopes: ['repo'],
};

describe('credentialSecretsOf', () => {
  it("lists an OAuth credential's tokens, not its other members", () => {
    expect(credentialSecretsOf(oauth).sort()).toEqual([ACCESS, REFRESH].sort());
  });

  it('adds the Basic value of a basic credential, and leaves the username out', () => {
    const basic: Credential = { type: 'basic', username: 'service-account', password: PASSWORD };

    expect(credentialSecretsOf(basic)).toEqual([
      PASSWORD,
      Buffer.from(`service-account:${PASSWORD}`).toString('base64'),
    ]);
  });

  it('takes only the members named as secrets of custom data and service account keys', () => {
    const custom: Credential = {
      type: 'custom',
      customType: 'signed',
      data: { region: 'eu-west-1-long', clientSecret: 'client-secret-placeholder', nested: { apiKey: 'nested-key-1' } },
    };
    const account: Credential = {
      type: 'service_account',
      provider: 'gcp',
      credentials: {
        type: 'service_account',
        private_key: 'private-key-placeholder',
        private_key_id: 'key-id-placeholder',
        token_uri: 'https://oauth2.example.com/token',
      },
    };

    expect(credentialSecretsOf(custom).sort()).toEqual(['client-secret-placeholder', 'nested-key-1']);
    expect(credentialSecretsOf(account)).toEqual(['private-key-placeholder']);
  });

  it(`skips values shorter than ${MIN_REDACTED_SECRET_LENGTH} characters`, () => {
    expect(credentialSecretsOf({ type: 'bearer', token: 'short' })).toEqual([]);
  });
});

describe('redactedCredential', () => {
  it('replaces the secret values and keeps the rest', () => {
    expect(redactedCredential(oauth)).toEqual({
      ...oauth,
      accessToken: REDACTED_CREDENTIAL_VALUE,
      refreshToken: REDACTED_CREDENTIAL_VALUE,
    });
  });
});

describe('withRedactedSerialization', () => {
  const credential = withRedactedSerialization(oauth);

  it('reads its members as they are', () => {
    expect(credential.type === 'oauth' && credential.accessToken).toBe(ACCESS);
  });

  it('serializes and inspects redacted', () => {
    expect(JSON.stringify({ credential })).not.toContain(ACCESS);
    expect(JSON.parse(JSON.stringify(credential))).toEqual(redactedCredential(oauth));
    expect(inspect({ credential }, { depth: 5 })).not.toContain(ACCESS);
  });

  it('gives a plain copy to a spread, which serializes the values', () => {
    expect(JSON.stringify({ ...credential })).toContain(ACCESS);
  });
});
