import { clientAssertionAudiences, clientAssertionIssuers } from '../client-assertion-audience.utils';

const unconfigured = { issuerPinned: false, allowedHostsChecked: false, audienceIssuers: [] };
const endpoint = (host: string) => ({ tokenPath: '/oauth/token', requestEndpoint: `https://${host}/oauth/token` });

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
});

describe('clientAssertionAudiences', () => {
  it('names the issuer, the token endpoint on its origin, and the request endpoint on its host', () => {
    const audiences = clientAssertionAudiences(
      { ...unconfigured, issuerPinned: true, requestIssuer: 'https://desk.example.com/mcp' },
      { tokenPath: '/oauth/token', requestEndpoint: 'http://desk.example.com/oauth/token' },
    );

    expect(audiences).toEqual([
      'https://desk.example.com/oauth/token',
      'https://desk.example.com/mcp',
      'http://desk.example.com/oauth/token',
    ]);
  });

  it('leaves out a request endpoint on another host', () => {
    const audiences = clientAssertionAudiences(
      { ...unconfigured, issuerPinned: true, requestIssuer: 'https://desk.example.com' },
      endpoint('billing.example.com'),
    );

    expect(audiences).toEqual(['https://desk.example.com/oauth/token', 'https://desk.example.com']);
  });

  it('names none while nothing configures the address', () => {
    const audiences = clientAssertionAudiences(
      { ...unconfigured, requestIssuer: 'https://billing.example.com' },
      endpoint('billing.example.com'),
    );

    expect(audiences).toEqual([]);
  });

  it('names no endpoint on the Host when the Host is not an expectedAudience origin', () => {
    const audiences = clientAssertionAudiences(
      { ...unconfigured, requestIssuer: 'https://billing.example.com', audienceIssuers: ['https://desk.example.com'] },
      endpoint('billing.example.com'),
    );

    expect(audiences).toEqual(['https://desk.example.com/oauth/token', 'https://desk.example.com']);
  });
});
