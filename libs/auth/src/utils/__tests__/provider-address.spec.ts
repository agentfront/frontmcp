import { providerAddressProblem } from '../provider-address';

const PROBLEM = 'must be an https URL in production; only a loopback address may use http';

describe('providerAddressProblem', () => {
  it.each([
    'https://idp.corp.example',
    'HTTPS://idp.corp.example/token',
    'http://127.0.0.1:9400',
    'http://localhost/token',
  ])('takes %s in production', (url) => {
    expect(providerAddressProblem(url, true)).toBeUndefined();
  });

  it.each([
    'http://idp.corp.example',
    'http://10.0.0.5:8080/token',
    'http://localhost.corp.example',
    'ftp://idp',
    'idp',
    '',
  ])('refuses "%s" in production, and nothing outside it', (url) => {
    expect(providerAddressProblem(url, true)).toBe(PROBLEM);
    expect(providerAddressProblem(url, false)).toBeUndefined();
  });

  it('reads NODE_ENV when it is not told', () => {
    const before = process.env['NODE_ENV'];
    try {
      process.env['NODE_ENV'] = 'production';
      expect(providerAddressProblem('http://idp.corp.example')).toBe(PROBLEM);
      process.env['NODE_ENV'] = 'development';
      expect(providerAddressProblem('http://idp.corp.example')).toBeUndefined();
    } finally {
      process.env['NODE_ENV'] = before;
    }
  });
});
