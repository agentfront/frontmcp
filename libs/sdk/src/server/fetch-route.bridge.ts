// A web-standard route (#1583) as a `ServerRequestHandler`, behind the same guards on every host and adapter.
import {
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

/** The request's absolute URL: the base FrontMCP derives for it (Host, trusted proxy, public URL) and its path. */
function absoluteUrlOf(request: ServerRequest): string {
  const target = request.url ?? '';
  const queryStart = target.indexOf('?');
  const pathAndQuery = `${request.path}${queryStart === -1 ? '' : target.slice(queryStart)}`;
  try {
    return new URL(`${getRequestBaseUrl(request)}${pathAndQuery}`).href;
  } catch {
    return new URL(`http://localhost${pathAndQuery}`).href;
  }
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
        const onData = (chunk: Uint8Array | string) => {
          const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
          received += bytes.byteLength;
          if (received > limit) {
            release();
            controller.error(new PayloadTooLargeError(limit, received));
            return;
          }
          controller.enqueue(bytes);
          if ((controller.desiredSize ?? 0) <= 0) source.pause();
        };
        const onEnd = () => {
          finished = true;
          detach();
          controller.close();
        };
        const onError = (error: unknown) => {
          detach();
          controller.error(error);
        };
        const onClose = () => onError(new Error('The client closed the request before sending all of its body'));
        detach = () => {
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
  bytes: Uint8Array | undefined,
  streamed: StreamedBody | undefined,
): Request {
  const init: RequestInit & { duplex?: 'half' } = { method: request.method, headers: headersOf(request) };
  if (bytes) init.body = bytes as Uint8Array<ArrayBuffer>;
  if (streamed) {
    init.body = streamed.stream;
    init.duplex = 'half';
  }
  return new Request(absoluteUrlOf(request), init);
}

/** Serve a `fetch` route with a web `Request` of the host's request, and stream its `Response` back. */
export function fetchRouteHandler(fetchRoute: HttpFetchRouteHandler, bodyLimit: number): ServerRequestHandler {
  return async (req, res) => {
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
        response = await fetchRoute(toWebRequest(req, bytes, streamed), context);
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
