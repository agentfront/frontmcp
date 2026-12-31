/**
 * Credential resume-link signing Tests (Checkpoint 3b)
 *
 * Asserts the framework-signed mid-session connect token:
 *   - round-trips { sub, key, context } through sign → verify
 *   - is rejected on a wrong secret (HMAC mismatch, constant-time verify)
 *   - is rejected after expiry (short TTL enforced)
 *   - is rejected when tampered
 *   - buildCredentialResumeUrl produces a /oauth/connect URL with the token
 */

import { signData } from '@frontmcp/utils';

import {
  buildCredentialResumeUrl,
  connectAccountOf,
  CREDENTIAL_RESUME_KIND,
  signCredentialResumeToken,
  verifyCredentialResumeToken,
} from '../credential-resume-link';

const SECRET = 'server-signing-secret-32-bytes-minimum';

describe('credential resume-link', () => {
  it('round-trips sub/key/context through sign → verify', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme', context: 'resource-42' }, SECRET);
    const payload = verifyCredentialResumeToken(token, SECRET);
    expect(payload).toBeTruthy();
    expect(payload?.sub).toBe('user-1');
    expect(payload?.key).toBe('acme');
    expect(payload?.context).toBe('resource-42');
    expect(typeof payload?.exp).toBe('number');
  });

  it('omits context when not provided', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);
    const payload = verifyCredentialResumeToken(token, SECRET);
    expect(payload?.context).toBeUndefined();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);
    expect(verifyCredentialResumeToken(token, 'a-totally-different-secret')).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme', ttlMs: 1000 }, SECRET);
    // Valid now …
    expect(verifyCredentialResumeToken(token, SECRET, Date.now())).toBeTruthy();
    // … expired 2s later.
    expect(verifyCredentialResumeToken(token, SECRET, Date.now() + 2000)).toBeNull();
  });

  it('rejects a tampered token', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);
    // Flip the inner JSON's sub by decoding, mutating, re-encoding (sig now invalid).
    const json = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as { data: { sub: string }; sig: string };
    json.data.sub = 'attacker';
    const tampered = Buffer.from(JSON.stringify(json), 'utf8').toString('base64url');
    expect(verifyCredentialResumeToken(tampered, SECRET)).toBeNull();
  });

  it('names the server that made it, when it was given one', () => {
    const named = signCredentialResumeToken({ sub: 'user-1', key: 'acme', server: 'desk' }, SECRET);
    const unnamed = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);

    expect(verifyCredentialResumeToken(named, SECRET)?.server).toBe('desk');
    expect(verifyCredentialResumeToken(unnamed, SECRET)).not.toHaveProperty('server');
  });

  it('rejects malformed/garbage tokens', () => {
    expect(verifyCredentialResumeToken('not-a-valid-token', SECRET)).toBeNull();
    expect(verifyCredentialResumeToken('', SECRET)).toBeNull();
  });

  it('rejects a validly-signed token whose payload has the wrong shape', () => {
    // Sign a payload missing the required string fields, then verify it back.
    // verifyData passes (signature is valid) but the shape guard must reject it.
    const { signData } = require('@frontmcp/utils') as typeof import('@frontmcp/utils');
    const badJson = signData({ sub: 123, key: null, exp: 'soon' }, { secret: SECRET });
    const token = Buffer.from(badJson, 'utf8').toString('base64url');
    expect(verifyCredentialResumeToken(token, SECRET)).toBeNull();
  });

  it('builds a /oauth/connect URL carrying the token', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);
    const url = buildCredentialResumeUrl('https://host/mcp', token);
    expect(url.startsWith('https://host/mcp/oauth/connect?token=')).toBe(true);
    // Token is URL-encoded.
    const parsed = new URL(url);
    expect(parsed.searchParams.get('token')).toBe(token);
  });

  it('normalizes a trailing slash on the base path', () => {
    const token = signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET);
    const url = buildCredentialResumeUrl('https://host/mcp/', token);
    expect(url.startsWith('https://host/mcp/oauth/connect?token=')).toBe(true);
  });

  it('carries its kind, an id of its own and the account it names', () => {
    const first = verifyCredentialResumeToken(
      signCredentialResumeToken({ sub: 'user-1', key: 'acme', account: 'nour@example.com' }, SECRET),
      SECRET,
    );
    const second = verifyCredentialResumeToken(
      signCredentialResumeToken({ sub: 'user-1', key: 'acme' }, SECRET),
      SECRET,
    );

    expect(first).toMatchObject({ kind: CREDENTIAL_RESUME_KIND, account: 'nour@example.com', jti: expect.any(String) });
    expect(second?.jti).not.toBe(first?.jti);
  });

  it('refuses a payload that names confirm with anything but true', () => {
    const signed = (confirm: unknown) => {
      const payload = { kind: CREDENTIAL_RESUME_KIND, sub: 'user-1', key: 'acme', jti: 'j', exp: Date.now() + 60_000 };
      return Buffer.from(signData({ ...payload, confirm }, { secret: SECRET }), 'utf8').toString('base64url');
    };

    expect(verifyCredentialResumeToken(signed(true), SECRET)?.confirm).toBe(true);
    expect(verifyCredentialResumeToken(signed(false), SECRET)).toBeNull();
    expect(verifyCredentialResumeToken(signed('no'), SECRET)).toBeNull();
  });

  it('refuses a payload of another kind signed with the same secret', () => {
    const signed = (data: object) => Buffer.from(signData(data, { secret: SECRET }), 'utf8').toString('base64url');
    const exp = Date.now() + 60_000;

    expect(verifyCredentialResumeToken(signed({ sub: 'user-1', key: 'acme', exp }), SECRET)).toBeNull();
    expect(
      verifyCredentialResumeToken(signed({ kind: 'other', sub: 'user-1', key: 'acme', jti: 'j', exp }), SECRET),
    ).toBeNull();
  });

  it("refuses a token of 1.x's kind, which a 1.x server made and checked without the browser", () => {
    const signed = (data: object) => Buffer.from(signData(data, { secret: SECRET }), 'utf8').toString('base64url');
    const exp = Date.now() + 60_000;

    expect(CREDENTIAL_RESUME_KIND).toBe('credential-resume.v2');
    expect(
      verifyCredentialResumeToken(
        signed({ kind: 'credential-resume', sub: 'user-1', key: 'acme', jti: 'j', exp }),
        SECRET,
      ),
    ).toBeNull();
  });

  it('names an account by email, else name, else subject', () => {
    expect([
      connectAccountOf({ sub: 'u1', email: 'nour@example.com', name: 'Nour' }),
      connectAccountOf({ sub: 'u1', name: 'Nour' }),
      connectAccountOf({ sub: 'u1' }),
    ]).toEqual(['nour@example.com', 'Nour', 'u1']);
  });
});
