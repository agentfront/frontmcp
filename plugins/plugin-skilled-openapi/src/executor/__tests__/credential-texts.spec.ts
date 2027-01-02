import { credentialTextsOf } from '../credential-texts';

const PAIR = Buffer.from('billing:pass phrase:é').toString('base64');

describe('credentialTextsOf', () => {
  it('leaves out the user name of a Basic value without userNames', () => {
    const apiKey = `Basic ${Buffer.from('service:example-password').toString('base64')}`;
    expect(credentialTextsOf({ apiKey })).toContain('service');
    const texts = credentialTextsOf({ apiKey }, { userNames: false });
    expect(texts).not.toContain('service');
    expect(texts).toEqual(expect.arrayContaining(['service:example-password', 'example-password']));
  });

  it('names each credential of the request once', () => {
    const context = { jwt: 'jwt-1', apiKey: 'key-1', apiKeys: { 'X-Api-Key': 'key-1', 'X-Client': ' key-2 ' } };

    expect(credentialTextsOf({ ...context, oauth2Token: 'oauth-1' })).toEqual(['jwt-1', 'key-1', 'oauth-1', 'key-2']);
    expect(credentialTextsOf({})).toEqual([]);
  });

  it('names what follows a scheme by itself too', () => {
    expect(credentialTextsOf({ apiKey: 'Token abc-123' })).toEqual(['Token abc-123', 'abc-123']);
  });

  it('names the value of each part, without its quotes and percent-encoding', () => {
    const token = 'Token token="abc 123", nonce="n-1"';
    const cookie = 'theme=dark; sid=s%3Aabc.123; next=100%';

    expect(credentialTextsOf({ apiKey: token })).toEqual([token, 'token="abc 123", nonce="n-1"', 'abc 123', 'n-1']);
    expect(credentialTextsOf({ apiKeys: { Cookie: cookie } })).toEqual([
      cookie,
      'dark',
      's%3Aabc.123',
      's:abc.123',
      '100%',
    ]);
  });

  it.each([
    ['joined by an ampersand', 'client=app-1&secret=s-2', ['app-1&secret=s-2', 'app-1', 's-2']],
    ['with an ampersand in a value', 'secret=a&b-1; client=app-1', ['a&b-1', 'app-1', 'a']],
    ['with an equals sign in a value', 'secret=a=b-1', ['a=b-1']],
    ['in single quotes', "token='abc 1', nonce='n-1'", ['abc 1', 'n-1']],
    ['with an escaped quote', String.raw`token="ab\"c\\1", nonce="n-1"`, [String.raw`ab"c\1`, 'n-1']],
    ['with spaces around the equals sign', 'id=a-1;token = "abc 1"; nonce = n-1', ['a-1', 'abc 1', 'n-1']],
    ['after an empty value', 'realm= token=abc-1', ['abc-1', 'token=abc-1']],
    ['with a quote that is not closed', 'token="abc-1', ['abc-1']],
  ])('names the value of each part %s', (_form, credential, values) => {
    expect(credentialTextsOf({ apiKey: credential })).toEqual([credential, ...values]);
  });

  it('names no part for the padding of a base64 text', () => {
    expect(credentialTextsOf({ jwt: 'YWJjZA==' })).toEqual(['YWJjZA==']);
  });

  it('names the pair, the user name and the password of a Basic value', () => {
    expect(credentialTextsOf({ apiKey: `Basic ${PAIR}` })).toEqual([
      `Basic ${PAIR}`,
      PAIR,
      'billing:pass phrase:é',
      'billing',
      'pass phrase:é',
    ]);
  });
});
