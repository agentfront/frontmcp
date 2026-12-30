import { getVercelProductionUrl } from '../vercel-url.utils';

describe('getVercelProductionUrl', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  function urlFor(host: string, env: Record<string, string | undefined> = {}): string | undefined {
    process.env = { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: host, ...env };
    return getVercelProductionUrl();
  }

  it('is the host name Vercel gives, with https', () => {
    expect(urlFor('desk.example.org')).toBe('https://desk.example.org');
    expect(urlFor(' Desk.Example.org ')).toBe('https://desk.example.org');
    expect(urlFor('xn--bcher-kva.example')).toBe('https://xn--bcher-kva.example');
  });

  it.each([
    'https://desk.example.org',
    'user@desk.example.org',
    'desk.example.org/x',
    'desk.example.org?x=1',
    'desk.example.org#x',
    'desk.example.org:8443',
    '*.example.org',
    'desk example.org',
    '1.2',
    '999.999.999.999',
    '',
  ])('ignores "%s", which is not a bare host name', (value) => {
    expect(urlFor(value)).toBeUndefined();
  });

  it.each([
    ['a preview deployment', { VERCEL_ENV: 'preview' }],
    ['`vercel dev`', { VERCEL_ENV: 'development' }],
    ['a server that does not run on Vercel', { VERCEL: undefined }],
  ])('is unknown on %s', (_place, env) => {
    expect(urlFor('desk.example.org', env)).toBeUndefined();
  });
});
