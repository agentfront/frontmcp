/**
 * `RemoteOAuthTokenSource` reads the remote's protected resource metadata (RFC 9728) and its authorization server's
 * metadata (RFC 8414): the resource it asks a token for is the remote's URL or origin, the metadata it uses names
 * exactly the issuer it was fetched for, and metadata requests follow redirects only within their origin. The remote's
 * own 401 challenge says first where its metadata is.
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
    if (init?.method === 'POST' && url.endsWith('/token')) tokenForms.push(new URLSearchParams(String(init.body)));
    return answers[url]?.(init) ?? json({}, 404);
  });
  return { asked, tokenForms };
}

const tokenAnswer: Answer = () => json({ access_token: 'issued', expires_in: 600 });

function source(remoteUrl: string, extra: { issuer?: string; tokenUrl?: string; scope?: string } = {}) {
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

  const spelledWithSlash = {
    'http://auth.test/.well-known/oauth-authorization-server': () =>
      json({ issuer: 'http://auth.test/', token_endpoint: 'http://auth.test/token' }),
    'http://auth.test/token': tokenAnswer,
  };

  it('uses metadata whose issuer is spelled exactly like the configured one', async () => {
    fakeNetwork(spelledWithSlash);

    await expect(source('http://remote.test/mcp', { issuer: 'http://auth.test/' }).authorization()).resolves.toBe(
      'Bearer issued',
    );
  });

  it('takes a trailing slash more or less for another issuer', async () => {
    const { tokenForms } = fakeNetwork(spelledWithSlash);

    await expect(source('http://remote.test/mcp', { issuer: 'http://auth.test' }).authorization()).rejects.toThrow(
      'no token endpoint found for http://auth.test (metadata is used only when its issuer is exactly that',
    );
    expect(tokenForms).toHaveLength(0);
  });

  it('asks for the metadata of an issuer with a path at three addresses, and never at its origin', async () => {
    const { asked } = fakeNetwork({
      'http://auth.test/.well-known/oauth-authorization-server': () =>
        json({ issuer: 'http://auth.test/tenant-a', token_endpoint: 'http://auth.test/tenant-a/token' }),
    });

    await expect(
      source('http://remote.test/mcp', { issuer: 'http://auth.test/tenant-a' }).authorization(),
    ).rejects.toThrow(RemoteAuthError);
    expect(asked.filter((url) => url.startsWith('http://auth.test'))).toEqual([
      'http://auth.test/.well-known/oauth-authorization-server/tenant-a',
      'http://auth.test/.well-known/openid-configuration/tenant-a',
      'http://auth.test/tenant-a/.well-known/openid-configuration',
    ]);
  });
});

describe("RemoteOAuthTokenSource — the remote's 401 challenge", () => {
  const PATH_FORM = 'http://remote.test/.well-known/oauth-protected-resource/mcp';
  const ROOT_FORM = 'http://remote.test/.well-known/oauth-protected-resource';
  const challenge =
    (value: string): Answer =>
    () =>
      new Response(null, { status: 401, headers: { 'www-authenticate': value } });
  const ownServer = {
    'http://remote.test/.well-known/oauth-authorization-server': () =>
      json({ issuer: 'http://remote.test', token_endpoint: 'http://remote.test/token' }),
    'http://remote.test/token': tokenAnswer,
  };
  const ofRemote = () => json({ resource: 'http://remote.test/mcp', authorization_servers: ['http://remote.test'] });
  const ofAnother = () => json({ resource: 'http://remote.test/other', authorization_servers: ['http://a.test'] });

  it.each([
    ['alone', 'Bearer resource_metadata="http://remote.test/meta?of=mcp"'],
    [
      'after another challenge and other parameters',
      'Basic realm="a, b", Bearer realm="mcp", scope="read write", resource_metadata="http://remote.test/meta?of=mcp"',
    ],
    ['with DPoP', 'DPoP algs="ES256", resource_metadata="http://remote.test/meta?of=mcp"'],
  ])('says first where the metadata is: %s', async (_name, value) => {
    const { asked } = fakeNetwork({
      ...ownServer,
      'http://remote.test/mcp': challenge(value),
      'http://remote.test/meta?of=mcp': ofRemote,
      [PATH_FORM]: ofAnother,
      [ROOT_FORM]: ofAnother,
    });

    await expect(source('http://remote.test/mcp').authorization()).resolves.toBe('Bearer issued');
    expect(asked.slice(0, 2)).toEqual(['http://remote.test/mcp', 'http://remote.test/meta?of=mcp']);
    expect(asked).not.toContain(PATH_FORM);
  });

  it.each([
    ['another origin', 'Bearer resource_metadata="http://elsewhere.test/meta"'],
    ['another port', 'Bearer resource_metadata="http://remote.test:8443/meta"'],
    ['no absolute URL', 'Bearer resource_metadata="/meta"'],
    ['two addresses', 'Bearer resource_metadata="http://remote.test/a", resource_metadata="http://remote.test/b"'],
    ['a scheme without tokens', 'Basic resource_metadata="http://remote.test/a"'],
  ])('is not followed to %s; the well-known addresses are asked in order', async (_name, value) => {
    const { asked } = fakeNetwork({ ...ownServer, 'http://remote.test/mcp': challenge(value), [ROOT_FORM]: ofRemote });

    await expect(source('http://remote.test/mcp').authorization()).resolves.toBe('Bearer issued');
    expect(asked.slice(0, 3)).toEqual(['http://remote.test/mcp', PATH_FORM, ROOT_FORM]);
  });

  it('counts only with metadata of this remote', async () => {
    const { tokenForms } = fakeNetwork({
      ...ownServer,
      'http://remote.test/mcp': challenge('Bearer resource_metadata="http://remote.test/meta"'),
      'http://remote.test/meta': ofAnother,
      [PATH_FORM]: ofRemote,
    });

    await expect(source('http://remote.test/mcp').authorization()).rejects.toThrow(
      /names the resource http:\/\/remote\.test\/other/,
    );
    expect(tokenForms).toHaveLength(0);
  });

  it('never widens the scope that is asked for', async () => {
    const { tokenForms } = fakeNetwork({
      ...ownServer,
      'http://remote.test/mcp': challenge('Bearer scope="admin"'),
      [PATH_FORM]: () =>
        json({
          resource: 'http://remote.test/mcp',
          authorization_servers: ['http://remote.test'],
          scopes_supported: ['admin'],
        }),
    });
    await source('http://remote.test/mcp').authorization();
    await source('http://remote.test/mcp', { scope: 'read' }).authorization();
    expect(tokenForms.map((form) => form.get('scope'))).toEqual([null, 'read']);
  });

  it("is asked for without the caller's or the connection's headers, and so is all metadata", async () => {
    const sent: Array<[string, string]> = [];
    const answers: Record<string, Answer> = { ...ownServer, [PATH_FORM]: ofRemote };
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sent.push([String(input), JSON.stringify([...new Headers(init?.headers)])]);
      return answers[String(input)]?.(init) ?? json({}, 401);
    });
    const withCallers = { headers: { authorization: 'Bearer of-the-caller', 'x-api-key': 'of-the-connection' } };

    await source('http://remote.test/mcp').send('http://remote.test/mcp', withCallers, { 'x-tenant': 'acme' });

    const beforeTheToken = sent.slice(
      0,
      sent.findIndex(([url]) => url.endsWith('/token')),
    );
    expect(beforeTheToken).toHaveLength(3);
    expect(beforeTheToken.filter(([, headers]) => /of-the-|authorization|acme/.test(headers))).toEqual([]);
  });
});

describe('RemoteOAuthTokenSource — a request the remote refuses', () => {
  it.each([
    [401, 2],
    [403, 1],
  ])('with HTTP %i is sent %i time(s)', async (status, times) => {
    const authorizations: Array<string | null> = [];
    let issued = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === 'http://auth.test/token') return json({ access_token: `t${++issued}`, expires_in: 600 });
      const authorization = new Headers(init?.headers).get('authorization');
      if (String(input) !== 'http://remote.test/mcp' || !authorization) return json({}, 404);
      authorizations.push(authorization);
      return new Response(null, { status, headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' } });
    });
    const tokens = source('http://remote.test/mcp', { tokenUrl: 'http://auth.test/token' });

    const response = await tokens.send('http://remote.test/mcp', { method: 'POST' }, {});

    expect(response.status).toBe(status);
    expect(authorizations).toEqual(['Bearer t1', 'Bearer t2'].slice(0, times));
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
      /no token endpoint found for http:\/\/remote\.test /,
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
