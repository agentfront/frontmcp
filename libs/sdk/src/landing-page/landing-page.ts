import { isPublicMode } from '@frontmcp/auth/schemas';
import { base64Encode, escapeHtml, sha256 } from '@frontmcp/utils';

import { httpRespond, type HttpOutput, type ScopeEntry, type ServerRequest } from '../common';
import type { LandingPageInfo, LandingPageOptions } from '../common/types/options/http';
import { authInfoFromAuthorization } from '../common/utils/auth-info.utils';
import { listAllOwnPages } from '../common/utils/list-all-pages.utils';
import { serverCardFields } from '../mcp-registry/mcp-registry.utils';
import { withMcpSurface } from '../transport/mcp-handlers/mcp-surface';

const PAGE_STYLE = [
  ':root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.5}',
  'body{margin:0;padding:2rem 1rem}',
  'main{max-width:46rem;margin:0 auto}',
  'h1{margin:0}',
  'h2{margin-top:2rem;border-bottom:1px solid #8884;padding-bottom:.25rem}',
  'h3{margin:1.25rem 0 .25rem;font-size:1rem}',
  '.meta{margin:.25rem 0;opacity:.7}',
  '.note{padding:.5rem .75rem;border-left:3px solid #4a7dff;background:#4a7dff1a}',
  'pre{padding:.75rem;overflow-x:auto;background:#8881;border-radius:6px}',
  'code{font-family:ui-monospace,monospace;font-size:.9em}',
  'ul{padding-left:1.25rem}',
  'li{margin:.5rem 0}',
].join('');

const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
const CUSTOM_PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'";
const ANONYMOUS_REQUEST_HEADERS = ['host', 'user-agent', 'x-forwarded-host', 'x-forwarded-proto'];

let builtInPagePolicy: string | undefined;

function pagePolicy(): string {
  builtInPagePolicy ??= `default-src 'none'; style-src 'sha256-${base64Encode(sha256(PAGE_STYLE))}'; base-uri 'none'; form-action 'none'`;
  return builtInPagePolicy;
}

function installNameOf(name: string): string {
  return (
    name
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      // eslint-disable-next-line regexp/no-super-linear-move -- the server name comes from its own config
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'mcp-server'
  );
}

function shellArgument(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The browser's request as an anonymous caller sends it: no credentials, cookies or session. */
function anonymousRequestOf(request: ServerRequest): Record<string, unknown> {
  const headers = Object.fromEntries(
    ANONYMOUS_REQUEST_HEADERS.filter((name) => request.headers[name] !== undefined).map((name) => [
      name,
      request.headers[name],
    ]),
  );
  const protocol = (request as { protocol?: string }).protocol;
  return { method: 'GET', path: request.path, url: request.url, protocol, headers, query: {} };
}

/** The tools `tools/list` gives an anonymous caller: none when the server's auth admits no anonymous caller. */
async function anonymousTools(scope: ScopeEntry, request: ServerRequest): Promise<LandingPageInfo['tools']> {
  const verified = await scope.runFlow('session:verify', { request: anonymousRequestOf(request), sessionless: true });
  if (verified?.kind !== 'authorized') return [];
  const authInfo = {
    ...authInfoFromAuthorization(verified.authorization),
    sessionIdPayload: { supportsElicitation: true },
  };
  const tools = await listAllOwnPages('tools/list', async (cursor) => {
    const page = await scope.runFlowForOutput('tools:list-tools', {
      request: { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
      ctx: withMcpSurface(scope, { authInfo }),
    });
    return { items: page.tools, nextCursor: page.nextCursor };
  });
  return tools.map(({ name, title, description }) => ({
    name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  }));
}

/** What the landing page shows: the server card's fields, and the tools an anonymous caller may list. */
export async function buildLandingPageInfo(scope: ScopeEntry, request: ServerRequest): Promise<LandingPageInfo> {
  const { info, registry } = scope.metadata;
  const { title, websiteUrl, endpointUrl } = serverCardFields(scope, request);
  const authOptions = scope.auth?.options;
  return {
    name: registry?.name ?? info.name,
    ...(title ? { title } : {}),
    version: info.version,
    ...(registry?.description ? { description: registry.description } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    url: endpointUrl,
    installName: installNameOf(info.name),
    hasAuth: !!authOptions && !isPublicMode(authOptions),
    tools: await anonymousTools(scope, request),
  };
}

function codeBlock(text: string): string {
  return `<pre><code>${escapeHtml(text)}</code></pre>`;
}

function toolsSection(info: LandingPageInfo): string {
  if (info.tools.length === 0) {
    return `<p>${info.hasAuth ? 'Sign in through your MCP client to see the tools.' : 'This server lists no tools.'}</p>`;
  }
  const items = info.tools.map((tool) => {
    const label = tool.title ? ` ${escapeHtml(tool.title)}` : '';
    const description = tool.description ? `<br>${escapeHtml(tool.description)}` : '';
    return `<li><code>${escapeHtml(tool.name)}</code>${label}${description}</li>`;
  });
  return `<ul>${items.join('')}</ul>`;
}

/** The built-in landing page: plain HTML with one style sheet, every value from the metadata escaped. */
export function renderLandingPage(info: LandingPageInfo): string {
  const heading = info.title ?? info.name;
  const cursorConfig = { mcpServers: { [info.installName]: { url: info.url } } };
  const vscodeConfig = { servers: { [info.installName]: { type: 'http', url: info.url } } };
  const description = info.description ? `<p>${escapeHtml(info.description)}</p>` : '';
  const website = info.websiteUrl
    ? `<p><a href="${escapeHtml(info.websiteUrl)}" rel="noopener noreferrer">${escapeHtml(info.websiteUrl)}</a></p>`
    : '';
  const signIn = info.hasAuth
    ? '<p class="note">Signing in happens in your MCP client, which opens the sign-in page when it connects.</p>'
    : '';
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">',
    `<title>${escapeHtml(heading)} - MCP server</title><style>${PAGE_STYLE}</style></head><body><main>`,
    `<h1>${escapeHtml(heading)}</h1><p class="meta">MCP server ${escapeHtml(info.name)}, version ${escapeHtml(info.version)}</p>`,
    description,
    website,
    '<h2>Connect</h2><p>This is the server&#39;s MCP URL. Add it to an MCP client:</p>',
    codeBlock(info.url),
    signIn,
    '<h3>Claude Code</h3>',
    codeBlock(`claude mcp add --transport http ${info.installName} ${shellArgument(info.url)}`),
    '<h3>Cursor</h3><p>In <code>.cursor/mcp.json</code> for this project, or <code>~/.cursor/mcp.json</code> for every project:</p>',
    codeBlock(JSON.stringify(cursorConfig, null, 2)),
    '<h3>VS Code</h3><p>In <code>.vscode/mcp.json</code>:</p>',
    codeBlock(JSON.stringify(vscodeConfig, null, 2)),
    '<h3>ChatGPT</h3><p>Open Plugins at chatgpt.com/plugins, choose + and then Add custom MCP server, and enter the MCP URL as the Server URL.</p>',
    `<h2>Tools</h2>${toolsSection(info)}`,
    '</main></body></html>',
  ].join('');
}

/** The landing page's response: the built-in page, or what `render` builds. */
export async function landingPageOutput(
  scope: ScopeEntry,
  request: ServerRequest,
  options: LandingPageOptions,
): Promise<HttpOutput> {
  const info = await buildLandingPageInfo(scope, request);
  if (!options.render) {
    return httpRespond.html(renderLandingPage(info), 200, {
      ...SECURITY_HEADERS,
      'Content-Security-Policy': pagePolicy(),
    });
  }
  const page = await options.render(info);
  if (typeof page !== 'string') return httpRespond.webResponse(page);
  return httpRespond.html(page, 200, { ...SECURITY_HEADERS, 'Content-Security-Policy': CUSTOM_PAGE_POLICY });
}
