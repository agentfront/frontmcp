import { subjectIssuerOf } from '../subject-issuer';

describe('subjectIssuerOf', () => {
  it("is the token's issuer without another issuer", () => {
    expect(subjectIssuerOf('https://mcp.example', undefined)).toBe('https://mcp.example');
    expect(subjectIssuerOf('https://mcp.example', '')).toBe('https://mcp.example');
  });

  it('is principalIssuer when it names another issuer', () => {
    expect(subjectIssuerOf('https://mcp.example', 'https://partner.example')).toBe('https://partner.example');
  });

  it("keeps the token's issuer when principalIssuer is that issuer with or without a trailing slash", () => {
    expect(subjectIssuerOf('https://a.example', 'https://a.example/')).toBe('https://a.example');
    expect(subjectIssuerOf('https://a.example/', 'https://a.example')).toBe('https://a.example/');
  });

  it.each(['', 'direct', 'webmcp'])("names an own user whose claims have iss '%s' with the scope's sign-in", (iss) => {
    expect(subjectIssuerOf(iss, undefined, 'https://desk.example')).toBe('https://desk.example');
    expect(subjectIssuerOf(iss, undefined)).toBe(iss);
    expect(subjectIssuerOf(iss, 'https://partner.example', 'https://desk.example')).toBe('https://partner.example');
  });

  it('keeps the issuer the claims name, and the empty name of an issuer that gave none', () => {
    expect(subjectIssuerOf('https://a.example', undefined, 'https://desk.example')).toBe('https://a.example');
    expect(subjectIssuerOf('', '', 'https://desk.example')).toBe('');
  });
});
