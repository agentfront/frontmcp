import type { McpOpenAPITool } from 'mcp-from-openapi';

import { InvalidInputError } from '@frontmcp/sdk';
import { trimTrailing, validateBaseUrl } from '@frontmcp/utils';

import { refusedPaths } from './openapi.request-errors';

/** The text, with the URLs in it without a user name and a password. */
export function withoutUserInfo(text: string): string {
  return text.replace(/(https?:[/\\]+)[^/\\?#]*@/gi, '$1');
}

/** The error of a request to the URL. Where that has a user name or a password, its message shows the URL without them. */
export function requestErrorOf(error: unknown, url: string): unknown {
  if (withoutUserInfo(url) === url) return error;
  const message = error instanceof Error ? error.message : String(error);
  const shown = withoutUserInfo(message);
  return shown === message ? error : new Error(shown);
}

/**
 * The URL the operation's path is added to: its server's, with the default of each variable, or `baseUrl` when it has
 * none.
 *
 * @throws Error when it is no `http(s)` URL
 */
export function serverUrlOf(tool: McpOpenAPITool, baseUrl: string): string {
  const server = tool.metadata.servers?.[0];
  let url = server?.url || baseUrl;
  for (const [name, variable] of Object.entries(server?.variables ?? {})) {
    if (typeof variable?.default === 'string') url = url.replaceAll(`{${name}}`, () => variable.default);
  }
  if (url.includes('{')) {
    // The URL can hold a user name and a password, before its last `@`
    const [variable] = /\{[^{}]*\}/.exec(url.slice(url.lastIndexOf('@') + 1)) ?? [];
    const named = variable === undefined ? '' : ` '${variable}'`;
    throw new Error(`The server URL of operation '${tool.name}' has a variable${named} without a default`);
  }
  validateBaseUrl(withoutUserInfo(url));
  return trimTrailing(url, '/');
}

/** An empty segment before another one, or a `.` or `..` segment, which a URL does not keep. */
const LOST_SEGMENT = /\/(?:(?:\.|%2e){0,2}(?=\/)|(?:\.|%2e){1,2}$)/i;

/** Checks that the path template names one path, and that each parameter in it has a value. */
export function assertPathIsFilled(tool: McpOpenAPITool, given: string[]): void {
  const template = tool.metadata.path;
  if (!template.startsWith('/') || LOST_SEGMENT.test(template)) {
    throw new Error(
      `The path '${template}' of operation '${tool.name}' has to begin with '/', without an empty, '.' or '..' segment`,
    );
  }
  const rest = given.reduce((path, key) => path.replaceAll(`{${key}}`, ''), template);
  if (!rest.includes('{')) return;
  throw new InvalidInputError(`Failed to resolve all path parameters in ${template} for operation ${tool.name}`);
}

/**
 * A segment of a built path that is refused: `.` or `..`, or one that starts with `.;`, `..;` or the `;` of a value. A
 * value's own `;` is encoded (`%3B`); `/;id=7` is matrix style.
 */
const REFUSED_SEGMENT = /^(?:\.{1,2}(?:$|;|%3b)|%3b)/i;

/** Refuse a URL whose path parameters add a refused segment or leave the base path plus the template's literal prefix. */
export function assertPathStaysOnOperation(tool: McpOpenAPITool, apiBaseUrl: string, url: string): void {
  const [resolvedPath] = url.slice(apiBaseUrl.length).split('?', 1);
  const templatePath = tool.metadata.path;
  const templateSegments = templatePath.split('/');
  const addsRefusedSegment = resolvedPath
    .split('/')
    .some((segment, index) => REFUSED_SEGMENT.test(segment) && segment !== templateSegments[index]);
  const literalPrefix = templatePath.split('{')[0] ?? '';
  const expectedPathPrefix = new URL(`${apiBaseUrl}${literalPrefix}`).pathname;
  if (addsRefusedSegment || !new URL(url).pathname.startsWith(expectedPathPrefix)) throw refusedPaths(tool);
}
