import { inspect } from 'node:util';

import type { Credential } from '../../session';
import {
  credentialSecretsOf,
  MIN_REDACTED_SECRET_LENGTH,
  redactCredentialText,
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

  it('takes every value of custom data, whatever its name, since the data is opaque', () => {
    const custom: Credential = {
      type: 'custom',
      customType: 'http',
      data: { Authorization: 'Token custom-auth-placeholder', nested: { value: ['nested-value-1'] }, port: 443 },
    };

    expect(credentialSecretsOf(custom).sort()).toEqual(['Token custom-auth-placeholder', 'nested-value-1']);
    expect(JSON.stringify(withRedactedSerialization(custom))).not.toContain('custom-auth-placeholder');
    expect(redactedCredential(custom)).toEqual({
      ...custom,
      data: { Authorization: REDACTED_CREDENTIAL_VALUE, nested: { value: [REDACTED_CREDENTIAL_VALUE] }, port: 443 },
    });
  });

  it('takes only the members named as secrets of service account keys', () => {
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

describe('redactCredentialText', () => {
  it('replaces the secret values of the credentials given', () => {
    expect(redactCredentialText(`upstream refused ${REFRESH} (was ${ACCESS})`, [oauth])).toBe(
      'upstream refused [REDACTED] (was [REDACTED])',
    );
  });

  it('replaces them where a link or JSON writes them with escapes', () => {
    const key: Credential = { type: 'api_key', key: 'placeholder/1+"a"', headerName: 'X-Key' };

    expect(redactCredentialText('GET /?k=placeholder%2F1%2B%22a%22 {"key":"placeholder/1+\\"a\\""}', [key])).toBe(
      'GET /?k=[REDACTED] {"key":"[REDACTED]"}',
    );
  });

  it('replaces the password of a URL without a user name', () => {
    expect(redactCredentialText('connect redis://:p4ssw0rd-placeholder@cache.internal:6379 failed')).toBe(
      'connect redis://:[REDACTED]@cache.internal:6379 failed',
    );
  });

  it('replaces values that look like a credential, without any credential given', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.c2lnbmF0dXJl';
    const text = [
      'Authorization: Bearer abcdefgh12345678',
      `id token ${jwt}`,
      'redis://default:p4ssw0rd-placeholder@cache.internal:6379',
      'GET /oauth?client_id=app&access_token=at-placeholder&state=1',
      '{"client_secret": "cs-placeholder", "status": 401}',
      'api_key=ak-placeholder; password: pw-placeholder',
    ].join('\n');

    expect(redactCredentialText(text)).toBe(
      [
        'Authorization: Bearer [REDACTED]',
        'id token [REDACTED]',
        'redis://default:[REDACTED]@cache.internal:6379',
        'GET /oauth?client_id=app&access_token=[REDACTED]&state=1',
        '{"client_secret": "[REDACTED]", "status": 401}',
        'api_key=[REDACTED]; password: [REDACTED]',
      ].join('\n'),
    );
  });

  it('replaces a whole quoted value, spaces and escaped quotes included', () => {
    expect(redactCredentialText('password="correct horse battery staple" user=ann')).toBe(
      'password="[REDACTED]" user=ann',
    );
    expect(redactCredentialText('{\'secret\': \'two words\', "token": "a\\"b c"}')).toBe(
      '{\'secret\': \'[REDACTED]\', "token": "[REDACTED]"}',
    );
  });

  it('replaces a value named as a secret inside the value of another name', () => {
    expect(redactCredentialText('url=https://api.example.test/?api_key=topsecret123&page=2')).toBe(
      'url=https://api.example.test/?api_key=[REDACTED]&page=2',
    );
    expect(redactCredentialText('{"next": "https://x.test/?a=1&token=tk-placeholder"}')).toBe(
      '{"next": "https://x.test/?a=1&token=[REDACTED]"}',
    );
    expect(redactCredentialText('callback=api_key=ak-placeholder')).toBe('callback=api_key=[REDACTED]');
  });

  it('keeps text that names no secret as it is', () => {
    const text = 'GitHub answered 503: Service Unavailable (tokenUrl=https://github.com/login, user_id=42)';

    expect(redactCredentialText(text)).toBe(text);
  });

  it('runs in linear time on long input', () => {
    const long = `${'a'.repeat(200_000)} ${'token'.repeat(20_000)}= ${'-'.repeat(200_000)}`;
    const chained = 'a=b'.repeat(100_000);
    const quoted = `token="${'\\'.repeat(200_000)}`;
    const started = Date.now();

    redactCredentialText(long);
    redactCredentialText(chained);
    redactCredentialText(quoted);

    expect(Date.now() - started).toBeLessThan(1000);
  });
});
