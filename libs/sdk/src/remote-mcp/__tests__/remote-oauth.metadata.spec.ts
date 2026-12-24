/**
 * `RemoteOAuthTokenSource` reads the remote's protected resource metadata (RFC 9728) and its authorization server's
 * metadata (RFC 8414): the resource it asks a token for is the remote's URL or origin, the metadata it uses names
 * the issuer it was fetched for, and metadata requests follow redirects only within their origin.
 */
import { RemoteAuthError } from '../../errors';
import { RemoteOAuthTokenSource } from '../remote-oauth';

type Answer = (init: RequestInit | undefined) => Response;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const redirectTo = (location: string, status = 302) => new Response(null, { status, headers: { location } });

/** Replaces `fetch` with `answers`, by URL; records each URL asked and each token request's form. */
function fakeNetwork(answers: Record<string, Answer>) {
  const asked: string[] = [];
  const tokenForms: URLSearchParams[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    if (init?.method === 'POST') tokenForms.push(new URLSearchParams(String(init.body)));
    return answers[url]?.(init) ?? json({}, 404);
  });
  return { asked, tokenForms };
}

const tokenAnswer: Answer = () => json({ access_token: 'issued', expires_in: 600 });

function source(remoteUrl: string, extra: { issuer?: string; tokenUrl?: string } = {}) {
  return new RemoteOAuthTokenSource('status', remoteUrl, { clientId: 'help-desk', clientSecret: 's3cret', ...extra });
}

afterEach(() => jest.restoreAllMocks());

describe('RemoteOAuthTokenSource — the resource a token is for', () => {
  it("asks a token for the remote's URL that its metadata names", async () => {
    const { tokenForms } = fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource/team-a/mcp': () =>
        json({ resource: 'http://remote.test/team-a/mcp', authorization_servers: ['http://remote.test'] }),
      'http://remote.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://remote.test', token_endpoint: 'http://remote.test/token' }),
      'http://remote.test/token': tokenAnswer,
    });

    await expect(source('http://remote.test/team-a/mcp').authorization()).resolves.toBe('Bearer issued');
    expect(tokenForms[0]?.get('resource')).toBe('http://remote.test/team-a/mcp');
  });

  it("accepts the remote's origin as the resource of metadata at the origin's root", async () => {
    const { tokenForms } = fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource': () => json({ resource: 'http://remote.test/' }),
      'http://remote.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://remote.test', token_endpoint: 'http://remote.test/token' }),
      'http://remote.test/token': tokenAnswer,
    });

    await source('http://remote.test/mcp').authorization();
    expect(tokenForms[0]?.get('resource')).toBe('http://remote.test/');
  });

  it("asks no token when the metadata names another path of the remote's origin", async () => {
    const { tokenForms } = fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource/team-a/mcp': () =>
        json({ resource: 'http://remote.test/team-b/mcp' }),
    });

    const asking = source('http://remote.test/team-a/mcp', { issuer: 'http://auth.test' }).authorization();

    await expect(asking).rejects.toThrow(RemoteAuthError);
    await expect(asking).rejects.toThrow(/names the resource http:\/\/remote\.test\/team-b\/mcp/);
    expect(tokenForms).toHaveLength(0);
  });
});

describe('RemoteOAuthTokenSource — the issuer of the metadata', () => {
  it('skips metadata that names another issuer, and uses the document of the configured one', async () => {
    const { tokenForms, asked } = fakeNetwork({
      'http://auth.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://auth.test', token_endpoint: 'http://auth.test/common/token' }),
      'http://auth.test/tenant-a/.well-known/openid-configuration': () =>
        json({ issuer: 'http://auth.test/tenant-a', token_endpoint: 'http://auth.test/tenant-a/token' }),
      'http://auth.test/tenant-a/token': tokenAnswer,
    });

    await source('http://remote.test/mcp', { issuer: 'http://auth.test/tenant-a' }).authorization();

    expect(tokenForms).toHaveLength(1);
    expect(asked).toContain('http://auth.test/tenant-a/token');
    expect(asked).not.toContain('http://auth.test/common/token');
  });

  it('fails when no metadata names the configured issuer', async () => {
    const { tokenForms } = fakeNetwork({
      'http://auth.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://auth.test', token_endpoint: 'http://auth.test/token' }),
    });

    await expect(
      source('http://remote.test/mcp', { issuer: 'http://auth.test/tenant-a' }).authorization(),
    ).rejects.toThrow(/no token endpoint found for http:\/\/auth\.test\/tenant-a/);
    expect(tokenForms).toHaveLength(0);
  });

  it('accepts an issuer spelled with a trailing slash', async () => {
    fakeNetwork({
      'http://auth.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://auth.test/', token_endpoint: 'http://auth.test/token' }),
      'http://auth.test/token': tokenAnswer,
    });

    await expect(source('http://remote.test/mcp', { issuer: 'http://auth.test' }).authorization()).resolves.toBe(
      'Bearer issued',
    );
  });
});

describe('RemoteOAuthTokenSource — redirects of metadata requests', () => {
  it('follows a redirect within the origin', async () => {
    fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource/mcp': () =>
        redirectTo('/metadata/protected-resource.json'),
      'http://remote.test/metadata/protected-resource.json': () => json({ resource: 'http://remote.test/mcp' }),
      'http://remote.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://remote.test', token_endpoint: 'http://remote.test/token' }),
      'http://remote.test/token': tokenAnswer,
    });

    await expect(source('http://remote.test/mcp').authorization()).resolves.toBe('Bearer issued');
  });

  it('does not follow a redirect to another origin, and reads the next well-known address', async () => {
    const { asked } = fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource/mcp': () => redirectTo('http://elsewhere.test/latest/'),
      'http://remote.test/.well-known/oauth-authorization-server': () => redirectTo('http://elsewhere.test/admin', 307),
      'http://remote.test/.well-known/openid-configuration': () =>
        json({ issuer: 'http://remote.test', token_endpoint: 'http://remote.test/token' }),
      'http://remote.test/token': tokenAnswer,
    });

    await expect(source('http://remote.test/mcp').authorization()).resolves.toBe('Bearer issued');
    expect(asked.some((url) => url.startsWith('http://elsewhere.test'))).toBe(false);
  });
});

describe('RemoteOAuthTokenSource — the issuer when none is configured or named', () => {
  it("uses only metadata that names the remote's origin as its issuer", async () => {
    const { tokenForms, asked } = fakeNetwork({
      'http://remote.test/.well-known/oauth-protected-resource/mcp': () => json({ resource: 'http://remote.test/mcp' }),
      'http://remote.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://remote.test/other', token_endpoint: 'http://remote.test/other/token' }),
      'http://remote.test/other/token': tokenAnswer,
    });

    await expect(source('http://remote.test/mcp').authorization()).rejects.toThrow(
      /no token endpoint found for http:\/\/remote\.test\//,
    );
    expect(tokenForms).toHaveLength(0);
    expect(asked).not.toContain('http://remote.test/other/token');
  });
});

describe('RemoteOAuthTokenSource — addresses in production', () => {
  const environment = process.env['NODE_ENV'];

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
  });

  afterEach(() => {
    process.env['NODE_ENV'] = environment;
  });

  const RULE = 'must be an https URL in production; only a loopback address may use http';

  it.each([
    ['http://remote.test/mcp', {}, `the remote URL http://remote.test/mcp ${RULE}`],
    [
      'https://remote.test/mcp',
      { tokenUrl: 'http://auth.test/token' },
      `remoteAuth.tokenUrl http://auth.test/token ${RULE}`,
    ],
    ['https://remote.test/mcp', { issuer: 'http://auth.test' }, `remoteAuth.issuer http://auth.test ${RULE}`],
    [
      'https://remote.test/mcp',
      { issuer: 'https://auth.test' },
      `the published token endpoint http://auth.test/token ${RULE}`,
    ],
  ])('asks no token for %s with %j when an address is on http', async (remoteUrl, extra, problem) => {
    const { tokenForms } = fakeNetwork({
      'https://auth.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'https://auth.test', token_endpoint: 'http://auth.test/token' }),
      'http://auth.test/token': tokenAnswer,
    });

    const outcome = await source(remoteUrl, extra)
      .authorization()
      .then(
        () => 'a token was asked for',
        (error: Error) => error.message,
      );

    expect(outcome).toContain(problem);
    expect(tokenForms).toHaveLength(0);
  });

  it('asks one over http on a loopback host', async () => {
    const { tokenForms } = fakeNetwork({ 'http://127.0.0.1:9400/token': tokenAnswer });

    await source('http://127.0.0.1:9500/mcp', { tokenUrl: 'http://127.0.0.1:9400/token' }).authorization();

    expect(tokenForms).toHaveLength(1);
  });
});
