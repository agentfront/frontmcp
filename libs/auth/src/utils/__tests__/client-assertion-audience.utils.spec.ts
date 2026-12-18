import { clientAssertionAudiences, clientAssertionIssuers } from '../client-assertion-audience.utils';

const endpoint = (host: string) => ({ tokenPath: '/oauth/token', requestEndpoint: `https://${host}/oauth/token` });

describe('clientAssertionIssuers', () => {
  it('takes the request issuer once configuration names the address', () => {
    expect(clientAssertionIssuers({ requestIssuer: 'https://desk.example.com', addressConfigured: true })).toEqual([
      'https://desk.example.com',
    ]);
  });

  it('takes none while the address follows the request', () => {
    expect(clientAssertionIssuers({ requestIssuer: 'https://billing.example.com', addressConfigured: false })).toEqual(
      [],
    );
  });

  it.each(['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001'])(
    'takes the loopback issuer %s with no configured address',
    (requestIssuer) => {
      expect(clientAssertionIssuers({ requestIssuer, addressConfigured: false })).toEqual([requestIssuer]);
    },
  );

  it('takes no DNS name that starts like a loopback one', () => {
    expect(clientAssertionIssuers({ requestIssuer: 'http://localhost.example.com', addressConfigured: false })).toEqual(
      [],
    );
  });
});

describe('clientAssertionAudiences', () => {
  it('names the issuer, the token endpoint on its origin, and the request endpoint on its host', () => {
    const audiences = clientAssertionAudiences(
      { requestIssuer: 'https://desk.example.com/mcp', addressConfigured: true },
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
      { requestIssuer: 'https://desk.example.com', addressConfigured: true },
      endpoint('billing.example.com'),
    );

    expect(audiences).toEqual(['https://desk.example.com/oauth/token', 'https://desk.example.com']);
  });

  it('names none while the address follows the request', () => {
    const audiences = clientAssertionAudiences(
      { requestIssuer: 'https://billing.example.com', addressConfigured: false },
      endpoint('billing.example.com'),
    );

    expect(audiences).toEqual([]);
  });
});
