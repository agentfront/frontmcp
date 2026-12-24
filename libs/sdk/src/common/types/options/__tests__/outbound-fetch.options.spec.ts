import { outboundFetchOptionsSchema } from '../outbound-fetch';

describe('outboundFetchOptionsSchema', () => {
  it('forwards nothing by default', () => {
    expect(outboundFetchOptionsSchema.parse({})).toEqual({
      forwardCallerTokenTo: [],
      forwardCustomHeadersTo: [],
      autoInjectTracingHeaders: true,
      requestTimeout: 30000,
    });
  });

  it('normalizes allow-listed URLs to their origins', () => {
    const options = outboundFetchOptionsSchema.parse({
      forwardCallerTokenTo: ['https://API.example.com/v1/users', 'https://api.example.com:443'],
      forwardCustomHeadersTo: ['http://internal.example:8080/path'],
    });

    expect(options.forwardCallerTokenTo).toEqual(['https://api.example.com', 'https://api.example.com']);
    expect(options.forwardCustomHeadersTo).toEqual(['http://internal.example:8080']);
  });

  it('takes host names, subdomain wildcards, addresses and CIDR ranges in the egress lists', () => {
    const entries = [
      'api.example.com',
      'API.example.com.',
      '*.svc.cluster.local',
      'localhost',
      'db_1.internal',
      '10.20.0.0/16',
      '203.0.113.7',
      '2001:db8::/32',
      '[2001:db8::7]',
    ];

    expect(outboundFetchOptionsSchema.parse({ egress: { allow: entries, deny: entries } }).egress).toMatchObject({
      allow: entries,
      deny: entries,
    });
  });

  it.each([
    '10.0.0.0/255.0.0.0',
    '10.0.0.*',
    '10.0.0.1-10.0.0.9',
    '10.0.0.1-9',
    '10.0.0.1/33',
    '10.1',
    'api.example.com:8443',
    'https://api.example.com',
    'api.example.com/v1',
    '.example.com',
    'api.*.com',
    '*',
    '',
  ])('rejects the egress entry "%s" and names it', (entry) => {
    for (const list of ['allow', 'deny']) {
      expect(() => outboundFetchOptionsSchema.parse({ egress: { [list]: [entry] } })).toThrow(
        `\\"${entry}\\" is not a host name`,
      );
    }
  });

  it('rejects an entry that is not an http(s) URL', () => {
    expect(() => outboundFetchOptionsSchema.parse({ forwardCallerTokenTo: ['api.example.com'] })).toThrow();
    expect(() => outboundFetchOptionsSchema.parse({ forwardCustomHeadersTo: ['ftp://files.example.com'] })).toThrow();
  });
});
