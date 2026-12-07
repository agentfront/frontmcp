import type { LandingPageInfo } from '../../common/types/options/http';
import { renderLandingPage } from '../landing-page';
import { isLandingPageRequest, landingPageOptionsOf } from '../landing-page.request';

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,*/*;q=0.8';

function scopeWith(landingPage: unknown, entryPath = '/mcp') {
  return { entryPath, routeBase: '', metadata: { http: { landingPage } } } as never;
}

describe('isLandingPageRequest', () => {
  it.each([
    ['a browser GET on the MCP path', 'GET', '/mcp', BROWSER_ACCEPT, true],
    ['the MCP path with a trailing slash', 'GET', '/mcp/', BROWSER_ACCEPT, true],
    ['a media type in capitals', 'GET', '/mcp', 'TEXT/HTML', true],
    ['HTML refused with q=0', 'GET', '/mcp', 'text/html; q=0, */*', false],
    ['HTML and the event stream', 'GET', '/mcp', 'text/html, text/event-stream', false],
    ['no Accept', 'GET', '/mcp', undefined, false],
    ['a POST', 'POST', '/mcp', BROWSER_ACCEPT, false],
    ['the legacy SSE path', 'GET', '/mcp/sse', BROWSER_ACCEPT, false],
    ['another path', 'GET', '/', BROWSER_ACCEPT, false],
  ])('for %s is %s', (_name, method, path, accept, expected) => {
    expect(isLandingPageRequest(scopeWith(true), { method, path, accept })).toBe(expected);
  });

  it('is on by default and off with http.landingPage false (BC2-006)', () => {
    const request = { method: 'GET', path: '/mcp', accept: BROWSER_ACCEPT };

    expect([undefined, false].map((landingPage) => isLandingPageRequest(scopeWith(landingPage), request))).toEqual([
      true,
      false,
    ]);
  });

  it('reads true or unset as the built-in page and an object as its options', () => {
    const render = () => '';

    expect([true, undefined, { render }].map((landingPage) => landingPageOptionsOf(scopeWith(landingPage)))).toEqual([
      {},
      {},
      { render },
    ]);
  });
});

describe('renderLandingPage', () => {
  const info: LandingPageInfo = {
    name: 'com.example/x',
    title: '<img src=x onerror=alert(1)>',
    version: '1"2',
    description: "Bob's <b>tools</b>",
    websiteUrl: 'https://example.com/?a="b"',
    url: "https://mcp.example.com/mcp?team=a&b='c'",
    installName: 'x',
    hasAuth: true,
    tools: [{ name: '<t>', title: '<T>', description: '</code><script>' }],
  };

  it('escapes every value from the metadata', () => {
    const page = renderLandingPage(info);

    expect(page).not.toMatch(/<img|<script|<b>|<t>|<T>/);
    expect(page).toContain('<h1>&lt;img src=x onerror=alert(1)&gt;</h1>');
    expect(page).toContain('href="https://example.com/?a=&quot;b&quot;"');
    expect(page).toContain('<li><code>&lt;t&gt;</code> &lt;T&gt;<br>&lt;/code&gt;&lt;script&gt;</li>');
  });

  it('quotes a URL the shell would split in the Claude Code command', () => {
    expect(renderLandingPage(info)).toContain(
      `claude mcp add --transport http x &#39;https://mcp.example.com/mcp?team=a&amp;b=&#39;\\&#39;&#39;c&#39;\\&#39;&#39;&#39;`,
    );
  });

  it('gives the Cursor and VS Code mcp.json shapes', () => {
    const page = renderLandingPage({ ...info, url: 'https://mcp.example.com/mcp' });
    const decode = (html: string) => html.replace(/&quot;/g, '"');
    const blocks = [...page.matchAll(/<pre><code>([^<]*)<\/code><\/pre>/g)].map((match) => decode(match[1]));

    expect(blocks.slice(2).map((block) => JSON.parse(block))).toEqual([
      { mcpServers: { x: { url: 'https://mcp.example.com/mcp' } } },
      { servers: { x: { type: 'http', url: 'https://mcp.example.com/mcp' } } },
    ]);
  });

  it('says that sign-in happens in the client, and lists no tools when there are none', () => {
    const page = renderLandingPage({ ...info, tools: [] });
    const publicPage = renderLandingPage({ ...info, hasAuth: false, tools: [] });

    expect({
      signIn: page.includes('Signing in happens in your MCP client, which opens the sign-in page when it connects.'),
      tools: page.includes('Sign in through your MCP client to see the tools.'),
      publicSignIn: publicPage.includes('sign-in'),
      publicTools: publicPage.includes('This server lists no tools.'),
    }).toEqual({ signIn: true, tools: true, publicSignIn: false, publicTools: true });
  });
});
