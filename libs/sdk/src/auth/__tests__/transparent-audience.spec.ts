/** The audiences of a transparent server, for an app with an endpoint of its own (`splitByApp`, `standalone`). */
import { createMockScopeEntry } from '../../__test-utils__';
import type { ScopeEntry } from '../../common';
import { transparentTokenAudiences } from '../transparent-audience';

const SERVER = 'https://mcp.example.com';

function endpoint(routeBase: string, entryPath = ''): ScopeEntry {
  return Object.assign(createMockScopeEntry(), { entryPath, routeBase });
}

describe('transparentTokenAudiences for an app with an endpoint of its own', () => {
  const fromHost = { audienceFromRequestHost: true };

  it("lists the server's address first, then the resource the endpoint names", () => {
    expect(transparentTokenAudiences(fromHost, SERVER, endpoint('/billing'))).toEqual([SERVER, `${SERVER}/billing`]);
    expect(transparentTokenAudiences(fromHost, `${SERVER}/mcp`, endpoint('/billing', '/mcp'))).toEqual([
      `${SERVER}/mcp`,
      SERVER,
      `${SERVER}/mcp/billing`,
    ]);
  });

  it('lists the loopback addresses of the endpoint in development and tests', () => {
    expect(transparentTokenAudiences({}, SERVER, endpoint('/billing'))).toEqual(
      ['localhost', '127.0.0.1', '[::1]'].flatMap((host) => [`http://${host}:3001`, `http://${host}:3001/billing`]),
    );
  });

  it('lists nothing more for the main endpoint', () => {
    expect(transparentTokenAudiences(fromHost, SERVER, endpoint(''))).toEqual([SERVER]);
  });

  it('keeps to expectedAudience when it is set', () => {
    const options = { ...fromHost, expectedAudience: 'desk-api' };
    expect(transparentTokenAudiences(options, SERVER, endpoint('/billing'))).toEqual(['desk-api']);
  });
});
