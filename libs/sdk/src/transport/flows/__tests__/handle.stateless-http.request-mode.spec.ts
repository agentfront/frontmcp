import 'reflect-metadata';

import { ServerRequestTokens } from '../../../common';
import { statelessRequestModeOf } from '../handle.stateless-http.flow';

function requestWith(fields: {
  session?: { id: string; payload?: Record<string, unknown> };
  userAgent?: string;
  query?: Record<string, string>;
}): any {
  return {
    headers: fields.userAgent ? { 'user-agent': fields.userAgent } : {},
    query: fields.query ?? {},
    [ServerRequestTokens.auth]: { token: 'verified-token', session: fields.session },
  };
}

describe('HandleStatelessHttpFlow - statelessRequestModeOf', () => {
  it('takes the platform and skills-only mode of a minted session', () => {
    const session = { id: 'minted', payload: { platformType: 'claude', skillsOnlyMode: true } };

    expect(statelessRequestModeOf(requestWith({ session, userAgent: 'openai-mcp/1.0.0' }))).toEqual({
      platformType: 'claude',
      skillsOnlyMode: true,
    });
  });

  it('takes them from the User-Agent and query of a signed-in request that has no session', () => {
    const request = requestWith({ userAgent: 'openai-mcp/1.0.0', query: { mode: 'skills_only' } });

    expect(statelessRequestModeOf(request)).toEqual({ platformType: 'openai', skillsOnlyMode: true });
  });

  it('names no platform for a User-Agent it does not know', () => {
    expect(statelessRequestModeOf(requestWith({ userAgent: 'curl/8.0' }))).toEqual({});
  });

  it('uses the configured platform mappings', () => {
    const request = requestWith({ userAgent: 'acme-agent/2.0' });
    const platformDetection = { mappings: [{ pattern: /acme-agent/, platform: 'claude' as const }], customOnly: false };

    expect(statelessRequestModeOf(request, platformDetection)).toEqual({ platformType: 'claude' });
  });
});
