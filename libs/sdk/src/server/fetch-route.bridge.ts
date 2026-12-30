// A web-standard route (#1583) as a `ServerRequestHandler`, behind the same guards on every host and adapter.
import { ReceivedBytes, trimTrailing } from '@frontmcp/utils';

import {
  getPinnedPublicUrl,
  getRequestBaseUrl,
  type HttpFetchRouteHandler,
  type HttpOutput,
  type ServerRequest,
  type ServerRequestHandler,
} from '../common';
import { PayloadTooLargeError } from '../errors';
import { writeHttpResponse, writeWebResponse } from './server.validation';

/** A request body streamed from the host's request, and how to let go of what the route did not read. */
interface StreamedBody {
  stream: ReadableStream<Uint8Array>;
  release(): void;
}

function payloadTooLarge(limit: number, length: number): HttpOutput {
  const error = new PayloadTooLargeError(limit, length);
  return {
    kind: 'json',
    status: 413,
    contentType: 'application/json; charset=utf-8',
    body: { jsonrpc: '2.0', id: null, error: error.toJsonRpcError() },
  };
}

const UNUSABLE_PATH: HttpOutput = {
  kind: 'json',
  status: 400,
  contentType: 'application/json; charset=utf-8',
  body: {
    error: 'Bad Request',
    message: 'The request path is not the path of its URL: send it without dot segments and backslashes',
  },
};

/** Whether two paths are the same once decoded: a URL encodes what a request line may hold as it is, such as `"`. */
function isSamePath(path: string, other: string): boolean {
  if (path === other) return true;
  try {
    return decodeURIComponent(path) === decodeURIComponent(other);
  } catch {
    return false;
  }
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/**
 * The request's absolute URL: the base FrontMCP derives for it (Host, trusted proxy, public URL) and its path.
 * `undefined` when that URL has another path than the one the route was matched on: a URL resolves dot segments and
 * reads `\` as `/`, and a `Host` may hold more than a host.
 */
function absoluteUrlOf(request: ServerRequest): string | undefined {
  const target = request.url ?? '';
  const queryStart = target.indexOf('?');
  const pathAndQuery = `${request.path}${queryStart === -1 ? '' : target.slice(queryStart)}`;
  const url = parseUrl(`${getRequestBaseUrl(request)}${pathAndQuery}`) ?? parseUrl(`http://localhost${pathAndQuery}`);
  const publicPath = trimTrailing(parseUrl(getPinnedPublicUrl() ?? '')?.pathname ?? '', '/');
  return url && isSamePath(url.pathname, `${publicPath}${request.path}`) ? url.href : undefined;
}

function headersOf(request: ServerRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers as Record<string, string | string[] | undefined>)) {
    if (value === undefined || name.startsWith(':')) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

/** Whether the request has a body still to read from the host's request stream. */
function hasUnreadBody(request: ServerRequest): boolean {
  if (typeof request.on !== 'function' || request.readableEnded) return false;
  return request.headers['transfer-encoding'] !== undefined || request.headers['content-length'] !== undefined;
}

/** Pieces of a streamed body smaller than this wait up to {@link JOIN_MS} for the next ones, to be handed on as one. */
const JOINED_BYTES = 4096;
const JOIN_MS = 20;

/** The host's request body as a web stream, read only as the route reads it and errored past `limit` bytes. */
function streamBodyOf(source: ServerRequest, limit: number): StreamedBody {
  let received = 0;
  let listening = false;
  let finished = false;
  let detach: () => void = () => undefined;
  const release = () => {
    detach();
    if (!finished) source.resume();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (listening) {
          source.resume();
          return;
        }
        listening = true;
        const joined = new ReceivedBytes(JOINED_BYTES);
        let joinedLength = 0;
        let nextHandOn: ReturnType<typeof setTimeout> | undefined;
        const handOnJoined = () => {
          clearTimeout(nextHandOn);
          nextHandOn = undefined;
          if (joinedLength === 0) return;
          joinedLength = 0;
          controller.enqueue(joined.take());
          if ((controller.desiredSize ?? 0) <= 0) source.pause();
        };
        const onData = (chunk: Uint8Array | string) => {
          const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
          received += bytes.byteLength;
          if (received > limit) {
            release();
            controller.error(new PayloadTooLargeError(limit, received));
            return;
          }
          joined.add(bytes);
          joinedLength += bytes.byteLength;
          if (joinedLength >= JOINED_BYTES) handOnJoined();
          else nextHandOn ??= setTimeout(handOnJoined, JOIN_MS);
        };
        const onEnd = () => {
          finished = true;
          handOnJoined();
          detach();
          controller.close();
        };
        const onError = (error: unknown) => {
          detach();
          controller.error(error);
        };
        const onClose = () => onError(new Error('The client closed the request before sending all of its body'));
        detach = () => {
          clearTimeout(nextHandOn);
          source.off('data', onData);
          source.off('end', onEnd);
          source.off('error', onError);
          source.off('close', onClose);
        };
        source.on('data', onData);
        source.on('end', onEnd);
        source.on('error', onError);
        source.on('close', onClose);
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
  return { stream, release };
}

/** The web `Request` of a host request: its body is the bytes a body parser kept, else the host's stream. */
function toWebRequest(
  request: ServerRequest,
  url: string,
  bytes: Uint8Array | undefined,
  streamed: StreamedBody | undefined,
): Request {
  const init: RequestInit & { duplex?: 'half' } = { method: request.method, headers: headersOf(request) };
  if (bytes) init.body = bytes as Uint8Array<ArrayBuffer>;
  if (streamed) {
    init.body = streamed.stream;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

/** Serve a `fetch` route with a web `Request` of the host's request, and stream its `Response` back. */
export function fetchRouteHandler(fetchRoute: HttpFetchRouteHandler, bodyLimit: number): ServerRequestHandler {
  return async (req, res) => {
    const url = absoluteUrlOf(req);
    if (url === undefined) return writeHttpResponse(res, UNUSABLE_PATH);
    const hasBodyMethod = req.method !== 'GET' && req.method !== 'HEAD';
    const bytes = hasBodyMethod ? req.bodyBytes : undefined;
    let streamed: StreamedBody | undefined;
    if (hasBodyMethod && !bytes && hasUnreadBody(req)) {
      const declaredLength = Number(req.headers['content-length']);
      if (declaredLength > bodyLimit) return writeHttpResponse(res, payloadTooLarge(bodyLimit, declaredLength));
      streamed = streamBodyOf(req, bodyLimit);
    }
    try {
      let response: Response;
      try {
        const context = { params: { ...req.params }, authSession: req.authSession };
        response = await fetchRoute(toWebRequest(req, url, bytes, streamed), context);
      } catch (error) {
        if (error instanceof PayloadTooLargeError && !res.headersSent) {
          return writeHttpResponse(res, payloadTooLarge(bodyLimit, error.length ?? bodyLimit));
        }
        throw error;
      }
      if (typeof response?.headers?.forEach !== 'function') {
        throw new TypeError('An http.routes fetch handler must return a Response');
      }
      // The Response's own headers decide its type, not the host's JSON default
      if (!response.headers.has('content-type')) res.removeHeader('Content-Type');
      await writeWebResponse(res, response);
    } finally {
      streamed?.release();
    }
  };
}
