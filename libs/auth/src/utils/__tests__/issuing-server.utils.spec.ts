import { acceptsIssuingServer, ISSUING_SERVER_CLAIM, issuingServerClaim } from '../issuing-server.utils';

describe('issuing server claim', () => {
  it('is frontmcp_server, set to the server name', () => {
    expect(ISSUING_SERVER_CLAIM).toBe('frontmcp_server');
    expect(issuingServerClaim('desk')).toEqual({ frontmcp_server: 'desk' });
  });

  it('is left out for a server with no name', () => {
    expect(issuingServerClaim(undefined)).toEqual({});
    expect(issuingServerClaim('')).toEqual({});
  });
});

describe('acceptsIssuingServer', () => {
  const unconfigured = { serverName: 'desk', addressConfigured: false };
  const configured = { serverName: 'desk', addressConfigured: true };

  it('accepts a token that names this server, with or without a configured address', () => {
    expect(acceptsIssuingServer({ frontmcp_server: 'desk' }, unconfigured)).toBe(true);
    expect(acceptsIssuingServer({ frontmcp_server: 'desk' }, configured)).toBe(true);
  });

  it('accepts a token that names no server, with or without a configured address', () => {
    expect(acceptsIssuingServer({ sub: 'user-1' }, unconfigured)).toBe(true);
    expect(acceptsIssuingServer({ sub: 'user-1' }, configured)).toBe(true);
  });

  it('accepts a token that names another server only with a configured address', () => {
    expect(acceptsIssuingServer({ frontmcp_server: 'billing' }, unconfigured)).toBe(false);
    expect(acceptsIssuingServer({ frontmcp_server: 'billing' }, configured)).toBe(true);
  });

  it('without a configured address, compares the value exactly, and a server with no name accepts none named', () => {
    expect(acceptsIssuingServer({ frontmcp_server: 'Desk' }, unconfigured)).toBe(false);
    expect(acceptsIssuingServer({ frontmcp_server: ['desk'] }, unconfigured)).toBe(false);
    expect(acceptsIssuingServer({ frontmcp_server: null }, unconfigured)).toBe(false);
    expect(acceptsIssuingServer({ frontmcp_server: '' }, unconfigured)).toBe(false);
    expect(acceptsIssuingServer({ frontmcp_server: 'desk' }, { serverName: undefined, addressConfigured: false })).toBe(
      false,
    );
    expect(acceptsIssuingServer({}, { serverName: undefined, addressConfigured: false })).toBe(true);
  });
});
