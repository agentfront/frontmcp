import { ISSUING_SERVER_CLAIM, issuingServerClaim, namesAnotherServer } from '../issuing-server.utils';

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

describe('namesAnotherServer', () => {
  it('is false for claims that name this server or name none', () => {
    expect(namesAnotherServer({ frontmcp_server: 'desk' }, 'desk')).toBe(false);
    expect(namesAnotherServer({ sub: 'user-1' }, 'desk')).toBe(false);
    expect(namesAnotherServer({}, undefined)).toBe(false);
  });

  it('is true for claims that name another server, or any server when this one has no name', () => {
    expect(namesAnotherServer({ frontmcp_server: 'billing' }, 'desk')).toBe(true);
    expect(namesAnotherServer({ frontmcp_server: 'desk' }, undefined)).toBe(true);
    expect(namesAnotherServer({ frontmcp_server: '' }, 'desk')).toBe(true);
  });

  it('compares the value exactly, whatever its type', () => {
    expect(namesAnotherServer({ frontmcp_server: 'Desk' }, 'desk')).toBe(true);
    expect(namesAnotherServer({ frontmcp_server: ['desk'] }, 'desk')).toBe(true);
    expect(namesAnotherServer({ frontmcp_server: null }, 'desk')).toBe(true);
  });
});
