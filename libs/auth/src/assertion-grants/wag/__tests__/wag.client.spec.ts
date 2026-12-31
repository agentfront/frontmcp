import { decodeJwt, decodeProtectedHeader } from 'jose';

import { DpopKey } from '../../../dpop';
import { JWT_BEARER_GRANT_TYPE } from '../../assertion-grants.constants';
import {
  redeemWag,
  requestWag,
  wagRemoteErrorCode,
  wagRemoteErrorText,
  WagTokenEndpointError,
  wagTokenEndpointProblem,
} from '../wag.client';
import { WAG_GRANT_PROFILE, WAG_JWT_TYPE, WAG_TOKEN_TYPE } from '../wag.constants';

const TOKEN_ENDPOINT = 'https://as.example/token';
const WIP_TOKEN_ENDPOINT = 'https://wip.example/oauth/token';

interface SentRequest {
  url: string;
  init: RequestInit;
  form: Record<string, string>;
  headers: Headers;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fakeFetch(answer: () => Response) {
  const sent: SentRequest[] = [];
  const send = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = init ?? {};
    sent.push({
      url: String(input),
      init: request,
      form: Object.fromEntries(new URLSearchParams(String(request.body))),
      headers: new Headers(request.headers),
    });
    return answer();
  });
  return { send: send as unknown as typeof fetch, sent };
}

const issued = () => json({ access_token: 'access-1', token_type: 'Bearer', expires_in: 300, scope: '' });

describe('WAG constants', () => {
  it('are the registered identifiers', () => {
    expect(WAG_GRANT_PROFILE).toBe('urn:ietf:params:oauth:grant-profile:wag');
    expect(WAG_JWT_TYPE).toBe('oauth-wag+jwt');
    expect(WAG_TOKEN_TYPE).toBe('urn:ietf:params:oauth:token-type:wag');
  });
});

describe('requestWag', () => {
  it('sends the RFC 8693 token exchange form for a workload authorization grant', async () => {
    const { send, sent } = fakeFetch(() =>
      json({ access_token: 'grant-1', issued_token_type: WAG_TOKEN_TYPE, token_type: 'N_A', expires_in: 60 }),
    );

    const answer = await requestWag({
      tokenEndpoint: WIP_TOKEN_ENDPOINT,
      subjectToken: 'platform-token',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      audience: 'https://as.example',
      resource: 'https://mcp.example/mcp',
      scope: 'status:read',
      fetch: send,
    });

    expect(answer.access_token).toBe('grant-1');
    expect(sent[0]?.url).toBe(WIP_TOKEN_ENDPOINT);
    expect(sent[0]?.form).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: 'urn:ietf:params:oauth:token-type:wag',
      subject_token: 'platform-token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      audience: 'https://as.example',
      resource: 'https://mcp.example/mcp',
      scope: 'status:read',
    });
    expect(sent[0]?.headers.get('authorization')).toBeNull();
    expect(sent[0]?.init.redirect).toBe('manual');
  });

  it('authenticates with client_secret_basic when given a client secret, else names the client id', async () => {
    const withSecret = fakeFetch(() =>
      json({ access_token: 'grant-1', issued_token_type: WAG_TOKEN_TYPE, token_type: 'N_A' }),
    );
    const withId = fakeFetch(() =>
      json({ access_token: 'grant-2', issued_token_type: WAG_TOKEN_TYPE, token_type: 'N_A' }),
    );
    const base = {
      tokenEndpoint: WIP_TOKEN_ENDPOINT,
      subjectToken: 'platform-token',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      audience: 'https://as.example',
    };

    await requestWag({ ...base, clientId: 'gateway', clientSecret: 'shh', fetch: withSecret.send });
    await requestWag({ ...base, clientId: 'gateway', fetch: withId.send });

    expect(withSecret.sent[0]?.headers.get('authorization')).toBe(`Basic ${btoa('gateway:shh')}`);
    expect(withSecret.sent[0]?.form['client_id']).toBeUndefined();
    expect(withId.sent[0]?.headers.get('authorization')).toBeNull();
    expect(withId.sent[0]?.form['client_id']).toBe('gateway');
  });

  it('refuses an issued token of another type', async () => {
    const { send } = fakeFetch(() =>
      json({ access_token: 'id-jag', issued_token_type: 'urn:ietf:params:oauth:token-type:id-jag', token_type: 'N_A' }),
    );

    await expect(
      requestWag({
        tokenEndpoint: WIP_TOKEN_ENDPOINT,
        subjectToken: 'platform-token',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        audience: 'https://as.example',
        fetch: send,
      }),
    ).rejects.toThrow(WagTokenEndpointError);
  });
});

describe('redeemWag', () => {
  it('posts jwt-bearer with the assertion, resource and scope, and no client authentication', async () => {
    const { send, sent } = fakeFetch(issued);

    const answer = await redeemWag({
      tokenEndpoint: TOKEN_ENDPOINT,
      assertion: 'wag-1',
      resource: 'https://mcp.example/mcp',
      scope: 'status:read',
      fetch: send,
    });

    expect(answer).toEqual({ access_token: 'access-1', token_type: 'Bearer', expires_in: 300, scope: '' });
    expect(sent[0]?.form).toEqual({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: 'wag-1',
      resource: 'https://mcp.example/mcp',
      scope: 'status:read',
    });
    expect(sent[0]?.headers.get('authorization')).toBeNull();
    expect(sent[0]?.headers.get('dpop')).toBeNull();
    expect(sent[0]?.init.redirect).toBe('manual');
  });

  it('sends a DPoP proof for the token endpoint when given a key', async () => {
    const key = await DpopKey.generate();
    const { send, sent } = fakeFetch(issued);

    await redeemWag({
      tokenEndpoint: TOKEN_ENDPOINT,
      assertion: 'wag-1',
      resource: 'https://mcp.example/mcp',
      dpopKey: key,
      dpopNonce: 'nonce-1',
      fetch: send,
    });

    const proof = sent[0]?.headers.get('dpop') ?? '';
    expect(decodeProtectedHeader(proof)).toEqual(expect.objectContaining({ typ: 'dpop+jwt', jwk: key.publicJwk }));
    expect(decodeJwt(proof)).toEqual(expect.objectContaining({ htm: 'POST', htu: TOKEN_ENDPOINT, nonce: 'nonce-1' }));
    expect(decodeJwt(proof)['ath']).toBeUndefined();
  });

  it.each([
    ['http on another host', 'http://as.example/token', false],
    ['http on a loopback host in production', 'http://127.0.0.1:4000/token', true],
    ['another scheme', 'ftp://as.example/token', false],
  ])('refuses a token endpoint over %s before sending anything', async (_case, tokenEndpoint, production) => {
    const { send } = fakeFetch(issued);

    await expect(
      redeemWag({ tokenEndpoint, assertion: 'wag-1', resource: 'https://mcp.example', fetch: send, production }),
    ).rejects.toThrow(/must be an https URL/);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends to http on a loopback host outside production', async () => {
    const { send } = fakeFetch(issued);

    await redeemWag({
      tokenEndpoint: 'http://localhost:4000/token',
      assertion: 'wag-1',
      resource: 'http://localhost:4000/mcp',
      fetch: send,
      production: false,
    });

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect from the token endpoint', async () => {
    const { send } = fakeFetch(
      () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/token' } }),
    );

    const redeeming = redeemWag({ tokenEndpoint: TOKEN_ENDPOINT, assertion: 'wag-1', resource: 'r', fetch: send });

    await expect(redeeming).rejects.toThrow(WagTokenEndpointError);
    await expect(redeeming).rejects.toThrow(/redirect \(HTTP 307\), which is not followed/);
  });

  it('keeps a well-formed error code, the DPoP nonce, and the cleaned description of a refusal', async () => {
    const { send } = fakeFetch(() =>
      json({ error: 'use_dpop_nonce', error_description: 'send\r\nthe nonce' }, 400, { 'DPoP-Nonce': 'nonce-2' }),
    );

    const refusal = await redeemWag({
      tokenEndpoint: TOKEN_ENDPOINT,
      assertion: 'w',
      resource: 'r',
      fetch: send,
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(WagTokenEndpointError);
    expect(refusal).toMatchObject({
      status: 400,
      error: 'use_dpop_nonce',
      errorDescription: 'sendthe nonce',
      dpopNonce: 'nonce-2',
    });
  });

  it('drops a malformed error code and cuts a long description to 200 characters on one line', async () => {
    const description = `${'a'.repeat(100)}\n${'b'.repeat(5_000)}`;
    const { send } = fakeFetch(() => json({ error: 'Bad Thing', error_description: description }, 400));

    const refusal = (await redeemWag({
      tokenEndpoint: TOKEN_ENDPOINT,
      assertion: 'w',
      resource: 'r',
      fetch: send,
    }).catch((error: unknown) => error)) as WagTokenEndpointError;

    expect(refusal.error).toBeUndefined();
    expect(refusal.errorDescription).toHaveLength(200);
    expect(refusal.errorDescription).not.toContain('\n');
    expect(refusal.message).not.toContain('\n');
    expect(refusal.message).toContain('with this text from the remote server: "aaaa');
  });

  it('refuses a success answer without an access token', async () => {
    const { send } = fakeFetch(() => json({ token_type: 'Bearer' }));

    await expect(
      redeemWag({ tokenEndpoint: TOKEN_ENDPOINT, assertion: 'w', resource: 'r', fetch: send }),
    ).rejects.toMatchObject({ status: 200, error: 'invalid_response' });
  });

  it('refuses a success answer without a token type', async () => {
    const { send } = fakeFetch(() => json({ access_token: 'access-1' }));

    await expect(
      redeemWag({ tokenEndpoint: TOKEN_ENDPOINT, assertion: 'w', resource: 'r', fetch: send }),
    ).rejects.toMatchObject({ status: 200, error: 'invalid_response' });
  });

  it.each([
    ['null', 400, null],
    ['an array', 400, ['invalid_grant']],
    ['null with HTTP 200', 200, null],
  ])('answers JSON %s with WagTokenEndpointError and its status', async (_case, status, body) => {
    const { send } = fakeFetch(() => json(body, status));

    const refusal = await redeemWag({
      tokenEndpoint: TOKEN_ENDPOINT,
      assertion: 'w',
      resource: 'r',
      fetch: send,
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(WagTokenEndpointError);
    expect(refusal).toMatchObject({ status });
  });

  it('returns the DPoP nonce the server sent with the token', async () => {
    const { send } = fakeFetch(() =>
      json({ access_token: 'access-1', token_type: 'DPoP' }, 200, { 'DPoP-Nonce': 'nonce-3' }),
    );

    const answer = await redeemWag({ tokenEndpoint: TOKEN_ENDPOINT, assertion: 'w', resource: 'r', fetch: send });

    expect(answer).toEqual({ access_token: 'access-1', token_type: 'DPoP', dpopNonce: 'nonce-3' });
  });
});

describe('remote error text', () => {
  it.each([
    ['invalid_grant', 'invalid_grant'],
    ['Bad Thing', undefined],
    ['invalid-grant', undefined],
    ['a'.repeat(65), undefined],
    [42, undefined],
  ])('keeps the error code %p only when well formed', (value, expected) => {
    expect(wagRemoteErrorCode(value)).toBe(expected);
  });

  it('strips control and line separator characters', () => {
    expect(wagRemoteErrorText('one\u0000two\u001bthree\u0085four\u2028five\u007f')).toBe('onetwothreefourfive');
  });

  it('keeps nothing of a description made only of control characters', () => {
    expect(wagRemoteErrorText('\r\n\t')).toBeUndefined();
  });
});

describe('wagTokenEndpointProblem', () => {
  it.each([
    ['https://as.example/token', false, undefined],
    ['https://as.example/token', true, undefined],
    ['http://localhost:4000/token', false, undefined],
    ['http://[::1]:4000/token', false, undefined],
    ['http://localhost:4000/token', true, 'must be an https URL in production'],
    ['http://as.example/token', false, 'must be an https URL; only a loopback host may use http'],
    ['not a url', false, 'is not a URL'],
  ])('%s (production: %p)', (url, production, problem) => {
    expect(wagTokenEndpointProblem(url, production)).toBe(problem);
  });
});
