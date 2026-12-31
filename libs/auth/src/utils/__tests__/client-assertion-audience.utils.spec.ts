import { clientAssertionAudiences, clientAssertionIssuers } from '../client-assertion-audience.utils';

const unconfigured = { issuerPinned: false, allowedHostsChecked: false, audienceIssuers: [] };

describe('clientAssertionIssuers', () => {
  it.each([
    ['a pinned issuer', { issuerPinned: true }],
    ['checked allowed hosts', { allowedHostsChecked: true }],
  ])('takes the request issuer with %s', (_name, extra) => {
    const address = { ...unconfigured, ...extra, requestIssuer: 'https://desk.example.com' };

    expect(clientAssertionIssuers(address)).toEqual(['https://desk.example.com']);
  });

  it('takes none while nothing configures the address', () => {
    expect(clientAssertionIssuers({ ...unconfigured, requestIssuer: 'https://billing.example.com' })).toEqual([]);
  });

  it.each(['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001'])(
    'takes the loopback issuer %s with no configured address',
    (requestIssuer) => {
      expect(clientAssertionIssuers({ ...unconfigured, requestIssuer })).toEqual([requestIssuer]);
    },
  );

  it('takes no DNS name that starts like a loopback one', () => {
    expect(clientAssertionIssuers({ ...unconfigured, requestIssuer: 'http://localhost.example.com' })).toEqual([]);
  });

  it('takes the expectedAudience issuers, not the request issuer, when only expectedAudience names the address', () => {
    const address = {
      ...unconfigured,
      requestIssuer: 'https://billing.example.com',
      audienceIssuers: ['https://desk.example.com', 'https://help.example.com'],
    };

    expect(clientAssertionIssuers(address)).toEqual(['https://desk.example.com', 'https://help.example.com']);
  });

  it('takes the published issuer too when its host is one expectedAudience names, as behind a proxy that ends TLS', () => {
    const address = {
      ...unconfigured,
      requestIssuer: 'http://help.example.com/mcp',
      audienceIssuers: ['https://desk.example.com/mcp', 'https://help.example.com/mcp'],
    };

    expect(clientAssertionIssuers(address)).toEqual([
      'http://help.example.com/mcp',
      'https://desk.example.com/mcp',
      'https://help.example.com/mcp',
    ]);
  });

  it('takes the published issuer as it is written, a Host in capitals included', () => {
    const address = {
      ...unconfigured,
      requestIssuer: 'https://Desk.example.com',
      audienceIssuers: ['https://desk.example.com'],
    };

    expect(clientAssertionIssuers(address)).toContain('https://Desk.example.com');
  });

  it('does not take the published issuer of another port of a listed host', () => {
    const address = {
      ...unconfigured,
      requestIssuer: 'https://desk.example.com:8443',
      audienceIssuers: ['https://desk.example.com'],
    };

    expect(clientAssertionIssuers(address)).toEqual(['https://desk.example.com']);
  });
});

describe('clientAssertionAudiences', () => {
  const at = (requestEndpoint: string) => ({ tokenPath: '/oauth/token', requestEndpoint });
  const desk = 'https://desk.example.com/oauth/token';
  const pinned = { ...unconfigured, issuerPinned: true, requestIssuer: 'https://desk.example.com/mcp' };

  it('gives the issuer, and the token endpoint published beside it', () => {
    expect(clientAssertionAudiences(pinned, at(desk))).toEqual({
      audiences: ['https://desk.example.com/mcp'],
      publishedTokenEndpoint: desk,
      tokenEndpoints: [desk],
    });
  });

  it.each(['https://billing.example.com/oauth/token', 'http://desk.example.com/oauth/token'])(
    'gives no published token endpoint on another origin than the issuer: %s',
    (endpoint) => {
      expect(clientAssertionAudiences(pinned, at(endpoint))).toEqual({
        audiences: ['https://desk.example.com/mcp'],
        tokenEndpoints: [desk, endpoint],
      });
    },
  );

  it('gives none for a published issuer that no configuration vouches for', () => {
    const address = { ...unconfigured, requestIssuer: 'https://billing.example.com', audienceIssuers: [] };

    expect(clientAssertionAudiences(address, at('https://billing.example.com/oauth/token'))).toEqual({
      audiences: [],
      tokenEndpoints: ['https://billing.example.com/oauth/token'],
    });
  });
});
