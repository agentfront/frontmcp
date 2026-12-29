import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import {
  buildDpopChallenge,
  dpopAccessTokenHash,
  dpopFetch,
  DpopKey,
  DpopProofError,
  dpopTargetUri,
  tokenBindingOf,
  verifyDpopProof,
  type DpopProofCheck,
} from '../dpop';

const URL_ = 'https://mcp.example.com/mcp';

describe('tokenBindingOf', () => {
  it.each([
    ['no cnf', { sub: 'ada' }, undefined],
    ['the thumbprint of a DPoP key', { cnf: { jkt: 'thumb' } }, { jkt: 'thumb' }],
    ['a DPoP key and a certificate', { cnf: { jkt: 'thumb', 'x5t#S256': 'cert' } }, { jkt: 'thumb' }],
    ['a client certificate', { cnf: { 'x5t#S256': 'cert' } }, 'unsupported'],
    ['a jkt that is no string', { cnf: { jkt: 7 } }, 'unsupported'],
    ['an empty cnf', { cnf: {} }, 'unsupported'],
    ['a cnf that is no object', { cnf: null }, 'unsupported'],
  ])('reads %s', (_name, claims, binding) => {
    expect(tokenBindingOf(claims)).toEqual(binding);
  });
});

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = await exportJWK(pair.publicKey);
});

function proof(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  iatOffsetSeconds = 0,
): Promise<string> {
  return new SignJWT({ jti: `j-${Math.random()}`, htm: 'POST', htu: URL_, ath: dpopAccessTokenHash('tok'), ...claims })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: publicJwk, ...header })
    .setIssuedAt(Math.floor(Date.now() / 1000) + iatOffsetSeconds)
    .sign(privateKey);
}

async function refusal(check: Partial<DpopProofCheck> & { proof: string }): Promise<string | undefined> {
  try {
    await verifyDpopProof({ method: 'POST', url: URL_, accessToken: 'tok', ...check });
    return undefined;
  } catch (error) {
    return error instanceof DpopProofError ? error.reason : String(error);
  }
}

describe('verifyDpopProof', () => {
  it('accepts a proof for this request and returns its key thumbprint, ignoring the query', async () => {
    const key = await DpopKey.generate();
    const verified = await verifyDpopProof({
      proof: await key.proof('post', `${URL_}?x=1`, { accessToken: 'tok' }),
      method: 'POST',
      url: `${URL_}?y=2`,
      accessToken: 'tok',
      expectedJkt: key.thumbprint,
    });
    expect(verified.jkt).toBe(key.thumbprint);
  });

  it.each([
    ['wrong_type', () => proof({}, { typ: 'JWT' })],
    ['unsupported_algorithm', () => proof()],
    ['stale', () => proof({}, {}, -301)],
    ['stale', () => proof({}, {}, 301)],
    ['wrong_method', () => proof({ htm: 'GET' })],
    ['wrong_url', () => proof({ htu: 'https://mcp.example.com/other' })],
    ['wrong_token_hash', () => proof({ ath: dpopAccessTokenHash('other') })],
    ['missing_claim', () => proof({ jti: undefined })],
    ['invalid_key', () => proof({}, { jwk: { ...publicJwk, d: 'secret' } })],
    ['malformed', async () => 'not-a-jwt'],
  ])('refuses with %s', async (reason, make) => {
    const check = reason === 'unsupported_algorithm' ? { algorithms: ['PS256'] } : {};
    expect(await refusal({ proof: await make(), ...check })).toBe(reason);
  });

  it('refuses a proof by another key than the token is bound to, and a proof seen before', async () => {
    const claimed = new Set<string>();
    const claimOnce = async (key: string) => !claimed.has(key) && !!claimed.add(key);
    const once = await proof();

    expect(await refusal({ proof: once, expectedJkt: 'someone-else' })).toBe('wrong_key');
    expect(await refusal({ proof: once, claimOnce })).toBeUndefined();
    expect(await refusal({ proof: once, claimOnce })).toBe('replayed');
  });

  it.each([
    ['now', 0, 300],
    ['ahead of time', 300, 300],
    ['long ago', -299, 300],
    ['now, for a server that accepts proofs for a minute', 0, 60],
  ])(
    'remembers a proof signed %s past the last second an instance with a clock a minute behind accepts it',
    async (_when, ageSeconds, maxAgeSeconds) => {
      const nowMs = Math.floor(Date.now() / 1000) * 1000;
      jest.useFakeTimers({ now: nowMs });
      try {
        const claimOnce = jest.fn(async (_key: string, _ttlMs: number) => true);
        const signed = await proof({}, {}, ageSeconds);

        await verifyDpopProof({
          proof: signed,
          method: 'POST',
          url: URL_,
          accessToken: 'tok',
          claimOnce,
          maxAgeSeconds,
        });

        const [[, ttlMs]] = claimOnce.mock.calls;
        const lastAcceptedMs = nowMs + (ageSeconds + maxAgeSeconds + 1) * 1000;
        expect(nowMs + ttlMs).toBe(lastAcceptedMs + 60_000);
      } finally {
        jest.useRealTimers();
      }
    },
  );
});

describe('DPoP helpers', () => {
  it('compares target URIs by origin and path', () => {
    expect(dpopTargetUri('https://MCP.example.com:443/mcp?q=1#f')).toBe('https://mcp.example.com/mcp');
    expect(dpopTargetUri('not a url')).toBeUndefined();
  });

  it('builds a DPoP challenge with algs and the resource metadata', () => {
    expect(
      buildDpopChallenge({
        algorithms: ['ES256', 'PS256'],
        resourceMetadataUrl: 'https://mcp.example.com/.well-known/oauth-protected-resource',
        error: 'invalid_dpop_proof',
        errorDescription: 'bad "proof"',
      }),
    ).toBe(
      'DPoP error="invalid_dpop_proof", error_description="bad proof", algs="ES256 PS256", ' +
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
    );
  });

  it('sends the token with the DPoP scheme and a proof, and retries once with the nonce the server asks for', async () => {
    const key = await DpopKey.generate();
    const seen: Array<{ authorization: string | null; nonce: unknown }> = [];
    const server = jest.fn(async (request: Request) => {
      const proofHeader = request.headers.get('dpop') ?? '';
      const payload = JSON.parse(Buffer.from(proofHeader.split('.')[1] ?? '', 'base64url').toString()) as {
        nonce?: string;
      };
      seen.push({ authorization: request.headers.get('authorization'), nonce: payload.nonce });
      if (payload.nonce !== 'n-1') {
        return new Response('{}', {
          status: 401,
          headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-1' },
        });
      }
      return new Response('{}', { status: 200 });
    });
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);

    const response = await send(URL_, { method: 'POST', body: '{}' });

    expect(response.status).toBe(200);
    expect(seen).toEqual([
      { authorization: 'DPoP tok', nonce: undefined },
      { authorization: 'DPoP tok', nonce: 'n-1' },
    ]);
  });

  it('sends the body of a Request again when it retries with the nonce', async () => {
    const key = await DpopKey.generate();
    const bodies: string[] = [];
    const server = jest.fn(async (request: Request) => {
      bodies.push(await request.text());
      if (bodies.length === 1) {
        return new Response('{}', {
          status: 401,
          headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-1' },
        });
      }
      return new Response('{}', { status: 200 });
    });
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);

    const response = await send(new Request(URL_, { method: 'POST', body: '{"id":1}' }));

    expect(response.status).toBe(200);
    expect(bodies).toEqual(['{"id":1}', '{"id":1}']);
  });

  it('sends a Request body larger than the replay limit once, whole, and does not hold it for a retry', async () => {
    const key = await DpopKey.generate();
    const sizes: number[] = [];
    const server = jest.fn(async (request: Request) => {
      sizes.push((await request.arrayBuffer()).byteLength);
      return new Response('{}', {
        status: 401,
        headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-1' },
      });
    });
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);
    const chunk = new Uint8Array(256 * 1024);
    let left = 8;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
    });

    const response = await send(new Request(URL_, { method: 'POST', body, duplex: 'half' } as RequestInit));

    expect(response.status).toBe(401);
    expect(sizes).toEqual([8 * 256 * 1024]);
  });

  it('sends a streamed Request body within the replay limit again on the nonce retry', async () => {
    const key = await DpopKey.generate();
    const bodies: string[] = [];
    const server = jest.fn(async (request: Request) => {
      bodies.push(await request.text());
      return bodies.length === 1
        ? new Response('{}', {
            status: 401,
            headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-1' },
          })
        : new Response('{}', { status: 200 });
    });
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.enqueue(new TextEncoder().encode('2}'));
        controller.close();
      },
    });

    const response = await send(new Request(URL_, { method: 'POST', body, duplex: 'half' } as RequestInit));

    expect(response.status).toBe(200);
    expect(bodies).toEqual(['{"id":2}', '{"id":2}']);
  });

  it('rejects and cancels the body when the request is aborted while its body is still being read', async () => {
    const key = await DpopKey.generate();
    const server = jest.fn(async () => new Response('{}', { status: 200 }));
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);
    const cancelled = jest.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
      cancel: cancelled,
    });
    const controller = new AbortController();

    const pending = send(
      new Request(URL_, { method: 'POST', body, duplex: 'half', signal: controller.signal } as RequestInit),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('stop'));

    await expect(pending).rejects.toThrow('stop');
    expect(cancelled).toHaveBeenCalled();
    expect(server).not.toHaveBeenCalled();
  });

  it('rejects at once for a request whose signal is already aborted', async () => {
    const key = await DpopKey.generate();
    const server = jest.fn(async () => new Response('{}', { status: 200 }));
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);
    const body = new ReadableStream<Uint8Array>({ start() {} });

    await expect(
      send(
        new Request(URL_, {
          method: 'POST',
          body,
          duplex: 'half',
          signal: AbortSignal.abort(new Error('gone')),
        } as RequestInit),
      ),
    ).rejects.toThrow('gone');
    expect(server).not.toHaveBeenCalled();
  });

  it('does not retry a streamed body it cannot send twice', async () => {
    const key = await DpopKey.generate();
    const server = jest.fn(
      async () =>
        new Response('{}', {
          status: 401,
          headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-1' },
        }),
    );
    const send = dpopFetch(key, 'tok', server as unknown as typeof fetch);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    });

    const response = await send(URL_, { method: 'POST', body, duplex: 'half' } as RequestInit);

    expect(response.status).toBe(401);
    expect(server).toHaveBeenCalledTimes(1);
  });
});
