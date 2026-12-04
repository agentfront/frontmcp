import { parseAuthorizationCredentials, parseBearerToken } from './authorization';

/** What the call sites computed before: `/^Bearer\s+(.+)$/i` on the trimmed header, then the token trimmed. */
function previousBearer(header: string): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1].trim();
  return token ? token : undefined;
}

describe('parseBearerToken', () => {
  it('reads the token of a valid header', () => {
    expect(parseBearerToken('Bearer abc.def-ghi_jkl~mno+/=')).toBe('abc.def-ghi_jkl~mno+/=');
  });

  it('matches the scheme case-insensitively', () => {
    expect(parseBearerToken('bearer abc')).toBe('abc');
    expect(parseBearerToken('BEARER abc')).toBe('abc');
    expect(parseBearerToken('bEaReR abc')).toBe('abc');
  });

  it('accepts extra spaces and tabs around the token', () => {
    expect(parseBearerToken('Bearer    abc')).toBe('abc');
    expect(parseBearerToken('Bearer\tabc')).toBe('abc');
    expect(parseBearerToken('Bearer \t \tabc \t')).toBe('abc');
    expect(parseBearerToken('  Bearer abc  ')).toBe('abc');
  });

  it('keeps whitespace inside the token, as before', () => {
    expect(parseBearerToken('Bearer abc def')).toBe('abc def');
  });

  it('gives undefined for a missing or whitespace-only token', () => {
    expect(parseBearerToken('Bearer')).toBeUndefined();
    expect(parseBearerToken('Bearer ')).toBeUndefined();
    expect(parseBearerToken('Bearer  \t ')).toBeUndefined();
    expect(parseBearerToken('')).toBeUndefined();
    expect(parseBearerToken(undefined)).toBeUndefined();
  });

  it('gives undefined without the Bearer scheme', () => {
    expect(parseBearerToken('abc')).toBeUndefined();
    expect(parseBearerToken('Basic abc')).toBeUndefined();
    expect(parseBearerToken('Bearerabc')).toBeUndefined();
    expect(parseBearerToken('Token abc')).toBeUndefined();
    expect(parseBearerToken('Beare abc')).toBeUndefined();
  });

  it('gives undefined for a token that spans lines', () => {
    expect(parseBearerToken('Bearer abc\ndef')).toBeUndefined();
    expect(parseBearerToken('Bearer abc\rdef')).toBeUndefined();
    expect(parseBearerToken('Bearer abc\u2028def')).toBeUndefined();
  });

  it('gives the same token as the previous regular expression for every valid header', () => {
    const headers = [
      'Bearer abc',
      'bearer abc',
      'BEARER abc',
      'Bearer    abc',
      'Bearer\tabc',
      'Bearer \t abc',
      'Bearer abc def',
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      'Bearer abc  ',
      'Bearer',
      'Bearer ',
      'Bearer  ',
      'Basic abc',
      'abc',
      '',
    ];
    for (const header of headers) expect([header, parseBearerToken(header)]).toEqual([header, previousBearer(header)]);
  });

  it('parses a 200,000-character header of tabs in linear time', () => {
    const header = `Bearer${'\t'.repeat(200_000)}\n`;
    const started = performance.now();
    expect(parseBearerToken(header)).toBeUndefined();
    expect(parseBearerToken(`Bearer${'\t'.repeat(200_000)}x\n`)).toBe('x');
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('parseAuthorizationCredentials', () => {
  it('reads the credentials of the given scheme', () => {
    expect(parseAuthorizationCredentials('Basic dXNlcjpwYXNz', 'Basic')).toBe('dXNlcjpwYXNz');
    expect(parseAuthorizationCredentials('basic  dXNlcjpwYXNz ', 'Basic')).toBe('dXNlcjpwYXNz');
  });

  it('gives undefined for another scheme or no credentials', () => {
    expect(parseAuthorizationCredentials('Bearer abc', 'Basic')).toBeUndefined();
    expect(parseAuthorizationCredentials('Basic', 'Basic')).toBeUndefined();
    expect(parseAuthorizationCredentials('Basic abc', '')).toBeUndefined();
  });
});
