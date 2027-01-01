import { openDevTunnel, tunnelProvider } from '../open-tunnel';
import { publicMcpUrl, tunnelEnv, TunnelSetupError, withSecretsNamed } from '../tunnel';

const forward = jest.fn();

jest.mock('@ngrok/ngrok', () => ({ forward: (...args: unknown[]) => forward(...args) }), { virtual: true });

const TOKEN = 'secret-ngrok-token-value';

describe('frontmcp dev --tunnel (#1575)', () => {
  beforeEach(() => {
    forward.mockReset();
  });

  it('opens an ngrok tunnel to the dev port, letting ngrok read the token from the environment', async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    forward.mockResolvedValue({ url: () => 'https://calm-otter.ngrok.app', close });

    const tunnel = await openDevTunnel(
      true,
      { port: 3000 },
      { NGROK_AUTHTOKEN: TOKEN, NGROK_DOMAIN: 'calm-otter.ngrok.app' },
    );
    await tunnel.close();

    expect(tunnel.url).toBe('https://calm-otter.ngrok.app');
    expect(forward).toHaveBeenCalledWith({ addr: 3000, authtoken_from_env: true, domain: 'calm-otter.ngrok.app' });
    expect(JSON.stringify(forward.mock.calls)).not.toContain(TOKEN);
    expect(close).toHaveBeenCalled();
  });

  it('prefers --tunnel-domain over NGROK_DOMAIN', async () => {
    forward.mockResolvedValue({ url: () => 'https://mine.ngrok.app', close: jest.fn() });

    await openDevTunnel(
      'ngrok',
      { port: 3000, domain: 'mine.ngrok.app' },
      { NGROK_AUTHTOKEN: TOKEN, NGROK_DOMAIN: 'x' },
    );

    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ domain: 'mine.ngrok.app' }));
  });

  it('says where to get a token when NGROK_AUTHTOKEN is missing, and opens nothing', async () => {
    await expect(openDevTunnel(true, { port: 3000 }, {})).rejects.toThrow(
      new TunnelSetupError(
        '--tunnel needs an ngrok auth token in NGROK_AUTHTOKEN. Copy yours from ' +
          'https://dashboard.ngrok.com/get-started/your-authtoken into .env.local (never commit it).',
      ),
    );
    expect(forward).not.toHaveBeenCalled();
  });

  it('reports an ngrok failure without the token', async () => {
    forward.mockRejectedValue(new Error('authentication failed: The authtoken you specified is invalid'));

    const failure = openDevTunnel(true, { port: 3000 }, { NGROK_AUTHTOKEN: TOKEN });

    await expect(failure).rejects.toThrow(/ngrok could not open the tunnel: authentication failed/);
    await expect(failure).rejects.not.toThrow(new RegExp(TOKEN));
  });

  it('names the variable in place of its value when the reason of ngrok quotes a credential', async () => {
    forward.mockRejectedValue(new Error(`Your authtoken: ${TOKEN}\nAPI key: my-api-key\nERR_NGROK_107`));

    const failure = openDevTunnel(true, { port: 3000 }, { NGROK_AUTHTOKEN: ` ${TOKEN} `, NGROK_API_KEY: 'my-api-key' });

    await expect(failure).rejects.toThrow(
      new TunnelSetupError(
        'ngrok could not open the tunnel: Your authtoken: <NGROK_AUTHTOKEN>\nAPI key: <NGROK_API_KEY>\nERR_NGROK_107',
      ),
    );
  });

  it('gives the reason of a failure that is not an Error', async () => {
    forward.mockRejectedValue(`session closed for ${TOKEN}`);

    await expect(openDevTunnel(true, { port: 3000 }, { NGROK_AUTHTOKEN: TOKEN })).rejects.toThrow(
      new TunnelSetupError('ngrok could not open the tunnel: session closed for <NGROK_AUTHTOKEN>'),
    );
  });

  it('reports a tunnel that does not close in the same way', async () => {
    const close = jest.fn().mockRejectedValue(new Error(`session of ${TOKEN} is gone`));
    forward.mockResolvedValue({ url: () => 'https://calm-otter.ngrok.app', close });

    const tunnel = await openDevTunnel(true, { port: 3000 }, { NGROK_AUTHTOKEN: TOKEN });

    await expect(tunnel.close()).rejects.toThrow(
      new TunnelSetupError('ngrok could not close the tunnel: session of <NGROK_AUTHTOKEN> is gone'),
    );
  });

  it('names a variable for each spelling of its value, the longest value first', () => {
    const env = { LONG: 'abc def"1', SHORT: 'abc', EMPTY: ' ' };

    expect(withSecretsNamed('abc def"1 abc%20def%221 abc def\\"1 abc', ['SHORT', 'LONG', 'EMPTY', 'UNSET'], env)).toBe(
      '<LONG> <LONG> <LONG> <SHORT>',
    );
    expect(withSecretsNamed('the tunnel is at its limit', ['TWO'], { TWO: 'it' })).toBe('the tunnel is at its limit');
  });

  it('refuses a provider it does not know, naming the ones it has', () => {
    expect(() => tunnelProvider('cloudflared')).toThrow('Unknown tunnel provider "cloudflared". Available: ngrok');
  });

  it("points the dev server at the tunnel: public URL, and the tunnel's host allowed beside loopback", () => {
    const env = tunnelEnv('https://calm-otter.ngrok.app', 3000, { NODE_ENV: 'development' });

    expect(env['FRONTMCP_PUBLIC_URL']).toBe('https://calm-otter.ngrok.app');
    expect(env['FRONTMCP_ALLOWED_HOSTS']?.split(',')).toEqual(
      expect.arrayContaining(['localhost:3000', '127.0.0.1:3000', 'calm-otter.ngrok.app']),
    );
    expect(
      tunnelEnv('https://a.ngrok.app', 3000, { FRONTMCP_ALLOWED_HOSTS: 'mcp.local' })['FRONTMCP_ALLOWED_HOSTS'],
    ).toBe('mcp.local,a.ngrok.app');
  });

  it('names the public MCP endpoint with the server path', () => {
    expect(publicMcpUrl('https://a.ngrok.app', '/mcp')).toBe('https://a.ngrok.app/mcp');
    expect(publicMcpUrl('https://a.ngrok.app/')).toBe('https://a.ngrok.app/');
  });
});
