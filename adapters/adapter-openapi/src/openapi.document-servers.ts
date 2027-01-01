import { assertUrlSafe, normalizeSsrfOptions, SsrfError, type McpOpenAPITool } from 'mcp-from-openapi';

import { isEdgeRuntime, pinnedFetch, type PinnedFetch } from '@frontmcp/utils';

import { serverUrlOf } from './openapi.request-url';
import { inputSecuritySchemes } from './openapi.security';
import type { OpenApiAdapterOptions } from './openapi.types';

// With an empty `baseUrl` the requests go to the `servers` of the document, which its author chose, not the host.

/** The options that add a credential, or another value of the host or the caller, to a request. */
const VALUE_OPTIONS = [
  'staticAuth',
  'authProviderMapper',
  'securityResolver',
  'passthroughCallerToken',
  'additionalHeaders',
  'headersMapper',
  'inputTransforms',
  'bodyMapper',
] as const;

function valueOptionsOf(options: OpenApiAdapterOptions): string[] {
  const isSet = (value: unknown): boolean =>
    typeof value === 'object' && value !== null ? Object.keys(value).length > 0 : Boolean(value);
  const schemes = inputSecuritySchemes(options);
  const { global = [], perTool = {}, generator } = options.inputTransforms ?? {};
  const hasTransform = generator !== undefined || [global, ...Object.values(perTool)].some(({ length }) => length > 0);
  return [
    ...VALUE_OPTIONS.filter((name) => (name === 'inputTransforms' ? hasTransform : isSet(options[name]))),
    ...(schemes === 'all' || schemes.size > 0 ? ['credentials in the tool input'] : []),
  ];
}

function originOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).origin : undefined;
}

/**
 * Why requests to these URLs are not sent, or undefined when they are: what the adapter adds to a request goes only to
 * an origin that the host named, in `baseUrl` or in the `url` of the document.
 */
function originProblem(urls: readonly string[], options: OpenApiAdapterOptions): string | undefined {
  if (options.baseUrl) return undefined;
  const values = valueOptionsOf(options);
  if (values.length === 0) return undefined;
  const named = 'url' in options ? originOf(options.url) : undefined;
  const others = new Set(urls.map(originOf).filter((origin) => origin !== undefined && origin !== named));
  if (others.size === 0) return undefined;
  const more = others.size > 3 ? `, and ${others.size - 3} more` : '';
  return (
    `baseUrl is empty, so the calls go to the servers of the document (${[...others].slice(0, 3).join(', ')}${more}). ` +
    `With ${values.join(', ')}, they go only to the origin of the document's own URL: set baseUrl to the address of the API.`
  );
}

/**
 * Checks where the calls of the tools go when `baseUrl` is empty. A tool without a server that a request can use fails
 * when it is called.
 *
 * @throws Error when the adapter adds a value to its requests, and a server is not of the origin of the document's `url`
 */
export function assertServersNamed(tools: readonly McpOpenAPITool[], options: OpenApiAdapterOptions): void {
  if (options.baseUrl) return;
  const urls = tools.flatMap((tool) => {
    try {
      return [serverUrlOf(tool, '')];
    } catch {
      return [];
    }
  });
  const problem = originProblem(urls, options);
  if (problem !== undefined) throw new Error(`[OpenAPI Adapter: ${options.name}] ${problem}`);
}

/**
 * The `fetch` for a request. A server that the document names has to be at a public address: one inside the network is
 * named in `baseUrl`. What `loadOptions.refResolution` allows is for the documents that are read, so it allows no server
 * and leaves none out, but a host in its `blockedHosts` gets no request either. On Node.js the request connects to the
 * address that was judged.
 *
 * @param signal - Ends the wait for the address of the server, with its reason
 * @throws SsrfError when the server is not at a public address, or is blocked
 * @throws Error when the request has a value of the adapter, and the host did not name the origin
 */
export async function fetchOfServer(
  url: string,
  options: OpenApiAdapterOptions,
  signal?: AbortSignal,
): Promise<typeof fetch | PinnedFetch> {
  if (options.baseUrl) return fetch;
  const problem = originProblem([url], options);
  if (problem !== undefined) throw new Error(problem);
  const { blockedHosts } = options.loadOptions?.refResolution ?? {};
  const judged = assertUrlSafe(new URL(url).origin, normalizeSsrfOptions({ blockedHosts })).catch(withAdvice);
  const addresses = await untilAborted(judged, signal);
  return addresses.length === 0 || isEdgeRuntime() ? fetch : pinnedFetch(addresses);
}

/** What `work` gives, or the reason of `signal` once it aborts: nothing stops the system while it looks up a name. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Names `baseUrl` in the error of a server that is not at a public address. */
function withAdvice(error: unknown): never {
  if (!(error instanceof SsrfError) || !/internal address$/.test(error.message)) throw error;
  throw new SsrfError(
    `${error.message}, and the servers of a document have to be at public ones: name the API in baseUrl`,
    error.context,
  );
}
