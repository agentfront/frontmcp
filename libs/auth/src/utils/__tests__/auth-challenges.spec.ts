/** `authChallengesOf` reads every challenge of a `WWW-Authenticate` header (RFC 9110 section 11.6.1). */
import { authChallengesOf } from '../auth-challenges';

const read = (header: string | null) =>
  authChallengesOf(header).map(({ scheme, parameters }) => [scheme, Object.fromEntries(parameters)]);

describe('authChallengesOf', () => {
  it('reads quoted values, with commas, equals signs and escaped quotes in them', () => {
    expect(
      read('Bearer realm="a, b=\\"c\\"", resource_metadata="https://mcp.example/meta?x=1,2", scope="read write"'),
    ).toEqual([
      ['bearer', { realm: 'a, b="c"', resource_metadata: 'https://mcp.example/meta?x=1,2', scope: 'read write' }],
    ]);
  });

  it('reads several challenges, with names in any case, bare values and space around the equals sign', () => {
    expect(
      read('Basic realm=old, Negotiate, DPoP algs="ES256" , BEARER Resource_Metadata = "https://a.example"'),
    ).toEqual([
      ['basic', { realm: 'old' }],
      ['negotiate', {}],
      ['dpop', { algs: 'ES256' }],
      ['bearer', { resource_metadata: 'https://a.example' }],
    ]);
  });

  it('takes the one value some schemes have for no challenge of its own', () => {
    expect(read('Negotiate YWJj, Bearer realm="api"')).toEqual([
      ['negotiate', {}],
      ['bearer', { realm: 'api' }],
    ]);
    expect(read('NTLM TlRM+/A==  ,Basic realm=old')).toEqual([
      ['ntlm', {}],
      ['basic', { realm: 'old' }],
    ]);
    expect(read('Negotiate YWJj==')).toEqual([['negotiate', {}]]);
    expect(read('Bearer realm=api, error = "invalid_token"')).toEqual([
      ['bearer', { realm: 'api', error: 'invalid_token' }],
    ]);
  });

  it('leaves out a parameter that is there twice, also a third time', () => {
    expect(read('Bearer scope="a", x="1", x="2", x="3"')).toEqual([['bearer', { scope: 'a' }]]);
  });

  it('reads nothing from no header, an empty one or one of other characters', () => {
    expect([read(null), read(''), read('  ,, '), read('"')]).toEqual([[], [], [], []]);
    expect(read('Bearer resource_metadata="https://cut.example')).toEqual([
      ['bearer', { resource_metadata: 'https://cut.example' }],
    ]);
  });

  it('takes time in proportion to the length of the header', () => {
    const startedAt = Date.now();
    for (const piece of ['a', '"', '\\', '=', 'a=', 'a="', ' ,']) authChallengesOf(piece.repeat(200_000));
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
