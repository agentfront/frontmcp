import type { IncomingMessage, ServerResponse } from 'node:http';

import type { FrontMcpConfigInput } from '@frontmcp/sdk';

import { createFrontMcpMiddleware, frontMcpPaths } from '../frontmcp-middleware';

const configWith = (http?: Record<string, unknown>) =>
  ({ info: { name: 'nest', version: '1.0.0' }, apps: [], http }) as FrontMcpConfigInput;

const fetchRoute = (path: string) => ({ method: 'GET', path, fetch: () => new Response('ok') });

describe('frontMcpPaths', () => {
  const savedEntryPath = process.env['FRONTMCP_HTTP_ENTRY_PATH'];

  afterEach(() => {
    if (savedEntryPath === undefined) delete process.env['FRONTMCP_HTTP_ENTRY_PATH'];
    else process.env['FRONTMCP_HTTP_ENTRY_PATH'] = savedEntryPath;
  });

  it('owns the entry path, discovery, OAuth and the literal start of each http.routes path', () => {
    const config = configWith({ entryPath: 'mcp/', routes: [fetchRoute('/files/:id'), fetchRoute('/status')] });

    expect(frontMcpPaths(config)).toEqual(['/mcp', '/.well-known', '/oauth', '/files', '/status']);
  });

  it('reads the entry path from FRONTMCP_HTTP_ENTRY_PATH when the config has none', () => {
    process.env['FRONTMCP_HTTP_ENTRY_PATH'] = '/agents';

    expect(frontMcpPaths(configWith())[0]).toBe('/agents');
  });

  it('takes the given paths instead of the defaults', () => {
    expect(frontMcpPaths(configWith(), ['/mcp/', 'oauth'])).toEqual(['/mcp', '/oauth']);
    expect(frontMcpPaths(configWith(), [`${'/'.repeat(50_000)}mcp${'/'.repeat(50_000)}`])).toEqual(['/mcp']);
  });

  it.each([
    ['no entry path', configWith(), undefined],
    [
      'a route that starts with a parameter',
      configWith({ entryPath: '/mcp', routes: [fetchRoute('/:slug')] }),
      undefined,
    ],
    ['the root in paths', configWith({ entryPath: '/mcp' }), ['/']],
  ])('refuses a prefix that takes every request: %s', (_name, config, paths) => {
    delete process.env['FRONTMCP_HTTP_ENTRY_PATH'];

    expect(() => frontMcpPaths(config, paths)).toThrow(/would take every request of the Nest application/);
  });
});

describe('createFrontMcpMiddleware', () => {
  const response = {} as ServerResponse;

  const dispatch = (url: string) => {
    const listener = jest.fn();
    const next = jest.fn();
    const request = { url } as IncomingMessage;
    createFrontMcpMiddleware(listener, ['/mcp', '/.well-known'])(request, response, next);
    return { servedByFrontMcp: listener.mock.calls.length === 1, passedToNest: next.mock.calls.length === 1, listener };
  };

  it.each(['/mcp', '/mcp?session=1', '/mcp/sse', '/.well-known/oauth-protected-resource/mcp'])(
    'hands %s to FrontMCP with the request untouched',
    (url) => {
      const { servedByFrontMcp, passedToNest, listener } = dispatch(url);

      expect(servedByFrontMcp).toBe(true);
      expect(passedToNest).toBe(false);
      expect(listener.mock.calls[0][0].url).toBe(url);
    },
  );

  it.each(['/', '/mcpx', '/hello', '/api/mcp'])('hands %s to the next Nest handler', (url) => {
    const { servedByFrontMcp, passedToNest } = dispatch(url);

    expect(servedByFrontMcp).toBe(false);
    expect(passedToNest).toBe(true);
  });
});
