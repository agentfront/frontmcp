import { errorResultOf, MCP_ERROR_CODES, PublicMcpError } from '../mcp.error';
import { ToolCredentialsRequiredError } from '../tool-credentials-required.error';

const CONNECT_URL = 'https://server/oauth/connect?token=signed';

describe('ToolCredentialsRequiredError', () => {
  it('is a public isError result in tools/call, and -32003 (never -32001) elsewhere', () => {
    const error = new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'] });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect(error.outcome).toBe('result');
    expect(error.mcpErrorCode).toBe(MCP_ERROR_CODES.FORBIDDEN);
    expect(error.code).toBe('TOOL_CREDENTIALS_REQUIRED');
  });

  it('tells the model what to ask the user, with the connect page, and keeps the page out of its message', () => {
    const error = new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'], authUrl: CONNECT_URL });

    expect(error.message).toBe('Connect github to use deploy.');
    expect(error.getInternalMessage()).not.toContain('http');
    expect(error.getPublicMessage()).toBe(`Connect github to use deploy: ${CONNECT_URL}`);
    expect(errorResultOf(error, false)).toEqual({
      content: [{ type: 'text', text: `Connect github to use deploy: ${CONNECT_URL}` }],
      isError: true,
      _meta: {
        code: 'TOOL_CREDENTIALS_REQUIRED',
        errorId: error.errorId,
        timestamp: expect.any(String),
        tool: 'deploy',
        providers: ['github'],
        authUrl: CONNECT_URL,
      },
    });
  });

  it('has one key spelling: no auth_url', () => {
    const error = new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'], authUrl: CONNECT_URL });

    expect(Object.keys(error.publicData()).sort()).toEqual(['authUrl', 'providers', 'tool']);
  });

  it('asks a caller that is not signed in to sign in, with no URL', () => {
    const error = new ToolCredentialsRequiredError({
      toolId: 'deploy',
      providers: ['github'],
      authUrl: CONNECT_URL,
      signInRequired: true,
    });

    expect(error.getPublicMessage()).toBe('Sign in to this server, then connect github to use deploy.');
    expect(error.publicData()).toEqual({ tool: 'deploy', providers: ['github'], signInRequired: true });
    expect(error.urlElicitations()).toEqual([]);
  });

  it('keeps a custom message and adds the page to it', () => {
    const error = new ToolCredentialsRequiredError({
      toolId: 'deploy',
      providers: ['github'],
      authUrl: CONNECT_URL,
      message: 'Your GitHub account is not connected.',
    });

    expect(error.getPublicMessage()).toBe(`Your GitHub account is not connected: ${CONNECT_URL}`);
  });

  describe('urlElicitations()', () => {
    it("names each provider's page, keyed for the 2026-07-28 retry", () => {
      const error = new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['github', 'slack'],
        authUrls: { github: CONNECT_URL, slack: 'https://server/oauth/connect?token=slack' },
      });

      expect(error.authUrl).toBe(CONNECT_URL);
      expect(error.urlElicitations()).toEqual([
        { key: 'connect-github', url: CONNECT_URL, message: 'Connect github to continue: tool "deploy" needs it.' },
        {
          key: 'connect-slack',
          url: 'https://server/oauth/connect?token=slack',
          message: 'Connect slack to continue: tool "deploy" needs it.',
        },
      ]);
    });

    it('uses authUrl for a single provider', () => {
      const error = new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'], authUrl: CONNECT_URL });

      expect(error.urlElicitations()).toEqual([expect.objectContaining({ key: 'connect-github', url: CONNECT_URL })]);
    });

    it('names none when a provider has no page, or only a path', () => {
      expect(
        new ToolCredentialsRequiredError({
          toolId: 'deploy',
          providers: ['github', 'slack'],
          authUrl: CONNECT_URL,
        }).urlElicitations(),
      ).toEqual([]);
      expect(
        new ToolCredentialsRequiredError({
          toolId: 'deploy',
          providers: ['github'],
          authUrl: '/oauth/connect?token=x',
        }).urlElicitations(),
      ).toEqual([]);
      expect(new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'] }).urlElicitations()).toEqual(
        [],
      );
    });

    it('names none for a connect URL without a host', () => {
      expect(
        new ToolCredentialsRequiredError({
          toolId: 'deploy',
          providers: ['github'],
          authUrl: 'https://',
        }).urlElicitations(),
      ).toEqual([]);
    });

    it('reads only the pages given, never an inherited property, for a provider named constructor', () => {
      const unmapped = new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['constructor', 'github'],
        authUrls: { github: CONNECT_URL },
      });
      const mapped = new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['constructor'],
        authUrls: { constructor: CONNECT_URL },
      });

      expect(unmapped.authUrl).toBe(CONNECT_URL);
      expect(unmapped.getPublicMessage()).toBe(`Connect constructor and github to use deploy: ${CONNECT_URL}`);
      expect(unmapped.urlElicitations()).toEqual([]);
      expect(mapped.urlElicitations()).toEqual([
        expect.objectContaining({ key: 'connect-constructor', url: CONNECT_URL }),
      ]);
    });
  });

  describe('with a confirmation code (#1694)', () => {
    const CODED_URL = 'https://server/oauth/connect?token=asks-for-the-code';
    const error = () =>
      new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['github', 'jira'],
        authUrls: { github: CONNECT_URL, jira: 'https://server/oauth/connect?token=j' },
        confirmations: { github: { url: CODED_URL, code: 'K7QM-2XRA' } },
      });

    it('opens the page that asks for the code, and shows the code, only in the URL elicitation of its page', () => {
      expect(error().urlElicitations()).toEqual([
        {
          key: 'connect-github',
          url: CODED_URL,
          message:
            'Connect github to continue: tool "deploy" needs it. The page asks for this confirmation code: K7QM-2XRA',
        },
        {
          key: 'connect-jira',
          url: 'https://server/oauth/connect?token=j',
          message: 'Connect jira to continue: tool "deploy" needs it.',
        },
      ]);
    });

    it('gives the model the page that asks for no code, and never the code', () => {
      const answered = error();

      expect(answered.authUrl).toBe(CONNECT_URL);
      expect(answered.getPublicMessage()).toBe(`Connect github and jira to use deploy: ${CONNECT_URL}`);
      expect(JSON.stringify(answered.publicData())).not.toContain('asks-for-the-code');
      expect(JSON.stringify(errorResultOf(answered, false))).not.toMatch(/K7QM-2XRA|asks-for-the-code/);
      expect(JSON.stringify(answered)).not.toMatch(/K7QM-2XRA|asks-for-the-code/);
    });

    it('names the page that asks for the code next to the URL elicitations that show it, under the same error id', () => {
      const answered = error();
      const shown = answered.urlElicitationError();

      expect(shown.getPublicMessage()).toBe(`Connect github and jira to use deploy: ${CODED_URL}`);
      expect(shown.publicData()).toEqual(expect.objectContaining({ authUrl: CODED_URL }));
      expect(shown.errorId).toBe(answered.errorId);
      expect(JSON.stringify(shown.publicData())).not.toContain('K7QM-2XRA');
    });

    it('gives the page that asks for no code when another provider has no page, so no client is asked', () => {
      const answered = new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['github', 'vault'],
        authUrls: { github: CONNECT_URL },
        confirmations: { github: { url: CODED_URL, code: 'K7QM-2XRA' } },
      });

      expect(answered.urlElicitations()).toEqual([]);
      expect(answered.getPublicMessage()).toBe(`Connect github and vault to use deploy: ${CONNECT_URL}`);
    });

    it('asks for the code in the URL elicitation and gives the model no page when no page skips the code', () => {
      const answered = new ToolCredentialsRequiredError({
        toolId: 'deploy',
        providers: ['github'],
        confirmations: { github: { url: CODED_URL, code: 'K7QM-2XRA' } },
      });

      expect(answered.urlElicitations()).toEqual([
        {
          key: 'connect-github',
          url: CODED_URL,
          message:
            'Connect github to continue: tool "deploy" needs it. The page asks for this confirmation code: K7QM-2XRA',
        },
      ]);
      expect(answered.authUrl).toBeUndefined();
      expect(answered.message).toBe('Connect github to use deploy.');
      expect(JSON.stringify(errorResultOf(answered, false))).not.toMatch(/K7QM-2XRA|asks-for-the-code/);
    });

    it('tells the model why there is no link, and what to do, only where a page is left without one', () => {
      const withoutLink = (providers: string[], authUrls: Record<string, string> = {}) =>
        new ToolCredentialsRequiredError({
          toolId: 'deploy',
          providers,
          authUrls,
          confirmations: { github: { url: CODED_URL, code: 'K7QM-2XRA' } },
        });

      expect(withoutLink(['github']).getPublicMessage()).toBe(
        'Connect github to use deploy.\nThe connect page of github asks for a confirmation code, which the MCP client ' +
          'shows the user by elicitation, so this answer gives no link to it. Once the user has connected there, or to ' +
          'have the code shown, run the tool again. If the client shows nothing, use one that supports elicitation, or ' +
          'ask the administrator of this server.',
      );
      expect(withoutLink(['jira', 'github'], { jira: CONNECT_URL }).getPublicMessage()).toContain(
        `Connect jira and github to use deploy: ${CONNECT_URL}\nThe connect page of github asks for`,
      );
      expect(withoutLink(['github'], { github: CONNECT_URL }).getPublicMessage()).toBe(
        `Connect github to use deploy: ${CONNECT_URL}`,
      );
      expect(withoutLink(['github']).urlElicitationError().getPublicMessage()).toBe(
        `Connect github to use deploy: ${CODED_URL}`,
      );
    });
  });
});
