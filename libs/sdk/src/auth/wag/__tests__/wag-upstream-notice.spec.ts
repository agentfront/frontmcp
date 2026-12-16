/**
 * A transparent server logs one info line when its upstream authorization server's metadata lists the WAG profile,
 * on the first metadata fetch it already makes to find the upstream's keys. Startup makes no request.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair } from 'jose';

import { JwksService, WAG_GRANT_PROFILE } from '@frontmcp/auth';

import { RemotePrimaryAuth } from '../../instances/instance.remote-primary-auth';
import { listsWagProfile, WAG_UPSTREAM_NOTICE, wagUpstreamNotice } from '../wag-upstream-notice';

// A loopback upstream outside production skips the address check, so every request goes to the mocked `fetch`
const UPSTREAM = 'http://127.0.0.1:4556';
const KEYS_URL = `${UPSTREAM}/keys`;
const AS_METADATA_URL = `${UPSTREAM}/.well-known/oauth-authorization-server`;

describe('listsWagProfile', () => {
  it.each([
    [{ authorization_grant_profiles_supported: [WAG_GRANT_PROFILE] }, true],
    [
      { authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:id-jag', WAG_GRANT_PROFILE] },
      true,
    ],
    [{ authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:id-jag'] }, false],
    [{ authorization_grant_profiles_supported: WAG_GRANT_PROFILE }, false],
    [{ grant_types_supported: [WAG_GRANT_PROFILE] }, false],
    [{}, false],
  ])('%j -> %s', (metadata, expected) => {
    expect(listsWagProfile(metadata)).toBe(expected);
  });
});

describe('wagUpstreamNotice', () => {
  it('logs the notice once, the first time a document lists the profile', () => {
    const log = jest.fn();
    const observe = wagUpstreamNotice(log);

    observe({ issuer: UPSTREAM });
    expect(log).not.toHaveBeenCalled();
    observe({ authorization_grant_profiles_supported: [WAG_GRANT_PROFILE] });
    observe({ authorization_grant_profiles_supported: [WAG_GRANT_PROFILE] });

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(WAG_UPSTREAM_NOTICE);
  });

  it('names the profile, the principal resolver and the experimental status', () => {
    expect(WAG_UPSTREAM_NOTICE).toContain(WAG_GRANT_PROFILE);
    expect(WAG_UPSTREAM_NOTICE).toContain('auth.principal');
    expect(WAG_UPSTREAM_NOTICE).toContain('experimental');
  });
});

describe('RemotePrimaryAuth — the WAG notice of a transparent server', () => {
  let mockFetch: jest.SpyInstance;
  let documents: Record<string, unknown>;

  function startServer() {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), verbose: jest.fn() };
    const scope = { logger, metadata: { http: {} }, registryFlows: jest.fn().mockResolvedValue(undefined) };
    const injectProvider = jest.fn();
    const providers = { getActiveScope: () => scope, injectProvider };
    const auth = new RemotePrimaryAuth(
      scope as never,
      providers as never,
      {
        mode: 'transparent',
        provider: UPSTREAM,
        expectedAudience: 'https://mcp.example.com',
      } as never,
    );
    const jwks = () =>
      injectProvider.mock.calls.find(([entry]) => entry.provide === JwksService)?.[0].value as JwksService;
    const noticeLines = () => logger.info.mock.calls.filter(([message]) => message === WAG_UPSTREAM_NOTICE);
    return { auth, jwks, noticeLines };
  }

  beforeEach(async () => {
    const jwk = await exportJWK((await generateKeyPair('ES256')).publicKey);
    documents = {
      [AS_METADATA_URL]: {
        issuer: UPSTREAM,
        jwks_uri: KEYS_URL,
        authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
      },
      [KEYS_URL]: { keys: [{ ...jwk, kid: 'k1', alg: 'ES256' }] },
    };
    mockFetch = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const body = documents[String(input)];
      return body ? Response.json(body) : new Response('not found', { status: 404 });
    });
  });

  afterEach(() => {
    mockFetch.mockRestore();
  });

  it('makes no metadata request at startup, and logs no notice', async () => {
    const { auth, noticeLines } = startServer();
    await auth.ready;

    expect(mockFetch).not.toHaveBeenCalled();
    expect(noticeLines()).toHaveLength(0);
  });

  it('logs the notice once, on the first metadata fetch, however many follow', async () => {
    const { auth, jwks, noticeLines } = startServer();
    await auth.ready;

    await jwks().getJwksForProvider({ id: 'first', issuerUrl: UPSTREAM });
    expect(mockFetch.mock.calls.map(([url]) => String(url))).toContain(AS_METADATA_URL);
    expect(noticeLines()).toHaveLength(1);

    await jwks().getJwksForProvider({ id: 'second', issuerUrl: UPSTREAM });
    expect(noticeLines()).toHaveLength(1);
  });

  it('logs nothing when the upstream metadata does not list the profile', async () => {
    documents[AS_METADATA_URL] = { issuer: UPSTREAM, jwks_uri: KEYS_URL };
    const { auth, jwks, noticeLines } = startServer();
    await auth.ready;

    await jwks().getJwksForProvider({ id: 'first', issuerUrl: UPSTREAM });

    expect(noticeLines()).toHaveLength(0);
  });
});
