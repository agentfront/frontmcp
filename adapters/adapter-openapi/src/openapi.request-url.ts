import type { McpOpenAPITool } from 'mcp-from-openapi';

import { InvalidInputError } from '@frontmcp/sdk';
import { trimTrailing, validateBaseUrl } from '@frontmcp/utils';

/** The text, with the URLs in it without a user name and a password. */
export function withoutUserInfo(text: string): string {
  return text.replace(/(https?:[/\\]+)[^/\\?#]*@/gi, '$1');
}

/** The request URL without what can carry a credential: a user name and a password, its query string and its fragment. */
export function urlForLogs(url: string): string {
  const queryStart = url.indexOf('?');
  const fragmentStart = url.indexOf('#');
  const cutPoints = [queryStart, fragmentStart].filter((index) => index !== -1);
  return withoutUserInfo(cutPoints.length === 0 ? url : url.slice(0, Math.min(...cutPoints)));
}

/**
 * The error of a request to the URL. `fetch` repeats a URL it can't read or doesn't take in its message, and in the
 * `input` of the cause: the error then is one with that URL as the log shows it, and without the cause.
 */
export function requestErrorOf(error: unknown, url: string): unknown {
  const spellings = [url, ...(URL.canParse(url) ? [new URL(url).href] : [])];
  const shown = (text: string) =>
    withoutUserInfo(spellings.reduce((rest, spelling) => rest.replaceAll(spelling, () => urlForLogs(url)), text));
  const { message, cause } = error instanceof Error ? error : { message: String(error), cause: undefined };
  const { message: reason, input } = (cause ?? {}) as { message?: unknown; input?: unknown };
  const texts = [message, reason, input].map(String);
  return texts.some((text) => shown(text) !== text) ? new Error(shown(message)) : error;
}

/**
 * Why no operation can be sent to a `baseUrl`, or `undefined` when it can. The path of the operation is added to its
 * end, so it can have a query, such as that of a proxy (`?url=`), but no fragment. The answer never holds the URL.
 */
export function baseUrlProblem(baseUrl: string): string | undefined {
  try {
    // With a path, as a request has: a URL alone is read without what a space or a control character ends it with
    validateBaseUrl(`${urlForLogs(baseUrl)}/`);
  } catch {
    return 'has to be an http:// or https:// URL with a host';
  }
  return baseUrl.includes('#')
    ? "cannot have a fragment ('#'): a request never sends what stands behind it"
    : undefined;
}

/** The most characters of a server URL with the defaults of its variables, which is the limit of the library. */
const MAX_SERVER_URL_LENGTH = 65_536;

/**
 * A server URL with the default of each variable, or undefined when they are too long. A default is a text: what is in
 * braces in it is no variable.
 */
function withDefaults(url: string, variables: Record<string, { default?: unknown } | undefined>): string | undefined {
  let left = MAX_SERVER_URL_LENGTH;
  const filled = url.replace(/\{([^{}]*)\}/g, (expression, name: string) => {
    const value = Object.hasOwn(variables, name) ? variables[name]?.default : undefined;
    if (typeof value !== 'string') return expression;
    left -= value.length;
    // Nothing more is filled in, and the URL is refused
    return left < 0 ? expression : value;
  });
  return left < 0 || (filled !== url && filled.length > MAX_SERVER_URL_LENGTH) ? undefined : filled;
}

/**
 * The URL the operation's path is added to: its server's, with the default of each variable, or `baseUrl` when it has
 * none.
 *
 * @throws Error when it is no `http(s)` URL, has a fragment, a variable without a default or defaults that are too long,
 * or is the document's and has a query
 */
export function serverUrlOf(tool: McpOpenAPITool, baseUrl: string): string {
  const server = tool.metadata.servers?.[0];
  // A space around a URL from the environment is no part of it
  const given = server?.url?.trim() || baseUrl.trim();
  const url = withDefaults(given, server?.variables ?? {});
  if (url === undefined) {
    throw new Error(
      `The defaults of its variables make the server URL of operation '${tool.name}' longer than ${MAX_SERVER_URL_LENGTH} characters`,
    );
  }
  if (url.includes('{')) {
    // The URL can hold a user name and a password, before its last `@`
    const [variable] = /\{[^{}]*\}/.exec(url.slice(url.lastIndexOf('@') + 1)) ?? [];
    const named = variable === undefined ? '' : ` '${variable}'`;
    throw new Error(`The server URL of operation '${tool.name}' has a variable${named} without a default`);
  }
  validateBaseUrl(`${urlForLogs(url)}/`);
  const isOfDocument = server?.url && !server.fromBaseUrl && url !== baseUrl.trim();
  const [mark] = (isOfDocument ? /[?#]/ : /#/).exec(url) ?? [];
  if (mark !== undefined) {
    throw new Error(
      `The server URL of operation '${tool.name}' has a ${mark === '?' ? 'query' : 'fragment'}, so no path can be added to it`,
    );
  }
  return trimTrailing(url, '/');
}

/** An empty segment before another one, or a `.` or `..` segment, which a URL does not keep; `..;v=1` is `..` to some. */
const LOST_SEGMENT = /\/(?:(?:\.|%2e){0,2}(?=\/)|(?:\.|%2e){1,2}$|(?:\.|%2e){2}(?:;|%3b))/i;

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
