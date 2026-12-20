/**
 * AuthorizationRequiredError: the progressive (app-level) authorization error.
 *
 * Its answer on each path (URL-mode elicitation, or an isError result) is tested in mcp-answer.user-action.spec.ts.
 */
import {
  AuthorizationRequiredError,
  authorizationRequiredMetaSchema,
  authorizationRequiredParamsSchema,
} from '../authorization-required.error';
import { errorResultOf, MCP_ERROR_CODES, PublicMcpError } from '../mcp.error';

const AUTH_URL = 'https://server.example/oauth/authorize?ticket=t';
// The text the model reads shows the page without its signed ticket
const AUTH_PAGE = 'https://server.example/oauth/authorize';

describe('AuthorizationRequiredError', () => {
  it('is a public isError result in tools/call, and -32003 (never -32001) elsewhere', () => {
    const error = new AuthorizationRequiredError({ appId: 'slack', toolId: 'slack:send_message' });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect(error.outcome).toBe('result');
    expect(error.statusCode).toBe(403);
    expect(error.mcpErrorCode).toBe(MCP_ERROR_CODES.FORBIDDEN);
    expect(error.code).toBe('AUTHORIZATION_REQUIRED');
  });

  describe('stateful session (the default)', () => {
    const error = new AuthorizationRequiredError({
      appId: 'slack',
      toolId: 'slack:send_message',
      authUrl: AUTH_URL,
      requiredScopes: ['chat:write'],
    });

    it('tells the model what to ask the user, with the authorization page', () => {
      expect(error.message).toBe('Authorize slack to use slack:send_message.');
      expect(error.getPublicMessage()).toBe(`Authorize slack to use slack:send_message: ${AUTH_PAGE}`);
    });

    it('answers with one camelCase _meta, and no snake_case duplicates', () => {
      const result = errorResultOf(error, false);

      expect(result.content).toEqual([
        { type: 'text', text: `Authorize slack to use slack:send_message: ${AUTH_PAGE}` },
      ]);
      expect(result._meta).toEqual({
        code: 'AUTHORIZATION_REQUIRED',
        errorId: error.errorId,
        timestamp: expect.any(String),
        app: 'slack',
        tool: 'slack:send_message',
        authUrl: AUTH_URL,
        requiredScopes: ['chat:write'],
      });
      expect(authorizationRequiredMetaSchema.safeParse(result._meta).success).toBe(true);
      for (const key of ['auth_url', 'authorization_required', 'session_mode', 'supports_incremental', 'elicit_id']) {
        expect(result._meta).not.toHaveProperty(key);
      }
    });

    it('names the authorization page for a URL-mode elicitation', () => {
      expect(error.urlElicitations()).toEqual([
        {
          key: 'authorize-slack',
          url: AUTH_URL,
          message: 'Authorize slack to continue: tool "slack:send_message" needs it.',
        },
      ]);
      expect(error.canUseIncrementalAuth()).toBe(true);
    });

    it('names no page for a path-only URL', () => {
      const pathOnly = new AuthorizationRequiredError({ appId: 'slack', toolId: 't', authUrl: '/oauth/authorize?x=1' });

      expect(pathOnly.urlElicitations()).toEqual([]);
      expect(pathOnly.publicData().authUrl).toBe('/oauth/authorize?x=1');
    });

    it.each(['https://', 'http://', 'https:', 'ftp://files.example.com/connect'])(
      'names no page for %s, which is not a complete http(s) URL with a host',
      (authUrl) => {
        expect(new AuthorizationRequiredError({ appId: 'slack', toolId: 't', authUrl }).urlElicitations()).toEqual([]);
      },
    );

    it('keeps the ticket of the link out of the text and in authUrl', () => {
      const authUrl = 'https://example.com/oauth/authorize?app=slack&tool=slack%3Asend&ticket=signed-ticket';
      const withTicket = new AuthorizationRequiredError({ appId: 'slack', toolId: 'slack:send', authUrl });
      const result = errorResultOf(withTicket, false);

      expect(result.content[0]).toEqual({
        type: 'text',
        text: 'Authorize slack to use slack:send: https://example.com/oauth/authorize?app=slack&tool=slack%3Asend',
      });
      expect(result._meta).toMatchObject({ authUrl });
      expect(withTicket.urlElicitations()[0].url).toBe(authUrl);
    });

    it('keeps the ticket out of the text of a path-only link', () => {
      const pathOnly = new AuthorizationRequiredError({
        appId: 'slack',
        toolId: 'slack:send',
        authUrl: '/oauth/authorize?app=slack&ticket=signed-ticket',
      });

      expect(pathOnly.getPublicMessage()).toBe('Authorize slack to use slack:send: /oauth/authorize?app=slack');
    });

    it('keeps a custom message and adds the page to it', () => {
      const custom = new AuthorizationRequiredError({
        appId: 'slack',
        toolId: 't',
        authUrl: AUTH_URL,
        message: 'Please authorize Slack.',
      });

      expect(custom.getPublicMessage()).toBe(`Please authorize Slack: ${AUTH_PAGE}`);
    });
  });

  describe('stateless session', () => {
    const error = new AuthorizationRequiredError({
      appId: 'slack',
      toolId: 'slack:send_message',
      authUrl: AUTH_URL,
      sessionMode: 'stateless',
    });

    it('drops the link and asks the user to sign in again', () => {
      expect(error.authUrl).toBeUndefined();
      expect(error.supportsIncremental).toBe(false);
      expect(error.getPublicMessage()).toBe("Sign in again to use slack:send_message: this session can't add slack.");
      expect(error.publicData()).toEqual({ app: 'slack', tool: 'slack:send_message', signInRequired: true });
      expect(error.urlElicitations()).toEqual([]);
    });
  });

  it('validates its constructor params', () => {
    expect(authorizationRequiredParamsSchema.safeParse({ appId: 'slack', toolId: 't' }).success).toBe(true);
    expect(authorizationRequiredParamsSchema.safeParse({ appId: '', toolId: 't' }).success).toBe(false);
  });

  it('describes a cancelled authorization', () => {
    expect(AuthorizationRequiredError.getCancelledMessage('slack', 't', AUTH_URL)).toContain(AUTH_URL);
    expect(AuthorizationRequiredError.getCancelledMessage('slack', 't')).toContain('re-authenticate');
  });
});
