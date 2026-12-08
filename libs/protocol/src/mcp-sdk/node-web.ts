// The Headers and Response of the MCP SDK's server bundle (dist/mcp/web.js): plain objects inside a request the Node
// transport handles, so a Node server never loads Node's fetch implementation (#948); the global ones anywhere else.
import { AsyncLocalStorage } from 'node:async_hooks';

type HeadersInput =
  | Record<string, string | readonly string[] | undefined>
  | Iterable<readonly [string, string]>
  | HeadersLike;

interface HeadersLike {
  forEach(callback: (value: string, key: string) => void): void;
}

export class NodeHeaders {
  private readonly map = new Map<string, string>();

  constructor(init?: HeadersInput | null) {
    if (!init) return;
    if (isHeadersLike(init)) init.forEach((value, key) => this.append(key, value));
    else if (Symbol.iterator in init)
      for (const [key, value] of init as Iterable<readonly [string, string]>) this.append(key, value);
    else {
      for (const [key, value] of Object.entries(init)) {
        if (value !== undefined) this.append(key, Array.isArray(value) ? value.join(', ') : String(value));
      }
    }
  }

  append(key: string, value: string): void {
    const name = key.toLowerCase();
    const current = this.map.get(name);
    this.map.set(name, current === undefined ? String(value) : `${current}, ${value}`);
  }

  set(key: string, value: string): void {
    this.map.set(key.toLowerCase(), String(value));
  }

  get(key: string): string | null {
    return this.map.get(key.toLowerCase()) ?? null;
  }

  has(key: string): boolean {
    return this.map.has(key.toLowerCase());
  }

  delete(key: string): void {
    this.map.delete(key.toLowerCase());
  }

  forEach(callback: (value: string, key: string, headers: NodeHeaders) => void): void {
    for (const [key, value] of this.map) callback(value, key, this);
  }

  entries(): IterableIterator<[string, string]> {
    return this.map.entries();
  }

  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  values(): IterableIterator<string> {
    return this.map.values();
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.map.entries();
  }
}

export type NodeResponseBody = string | Uint8Array | ReadableStream<Uint8Array> | null;

interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInput;
}

export class NodeResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: NodeHeaders;

  constructor(
    readonly body: NodeResponseBody = null,
    init: ResponseInit = {},
  ) {
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? '';
    this.headers = init.headers instanceof NodeHeaders ? init.headers : new NodeHeaders(init.headers);
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  static json(data: unknown, init: ResponseInit = {}): NodeResponse {
    const headers = new NodeHeaders(init.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return new NodeResponse(JSON.stringify(data), { ...init, headers });
  }
}

/** Set while the Node transport handles a request: the Responses the SDK builds then are {@link NodeResponse}s. */
export const nodeResponses = new AsyncLocalStorage<true>();

function isHeadersLike(value: unknown): value is HeadersLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as HeadersLike).forEach === 'function' &&
    typeof (value as { get?: unknown }).get === 'function'
  );
}

/** The SDK's `Response`: a {@link NodeResponse} inside a Node transport request, the global one anywhere else. */
export const Response = new Proxy(NodeResponse, {
  construct: (_, args: [NodeResponseBody?, ResponseInit?]) =>
    nodeResponses.getStore()
      ? new NodeResponse(...args)
      : new globalThis.Response(...(args as [BodyInit?, globalThis.ResponseInit?])),
  get: (target, key) =>
    key === 'json'
      ? (data: unknown, init?: ResponseInit) =>
          nodeResponses.getStore()
            ? NodeResponse.json(data, init)
            : globalThis.Response.json(data, init as globalThis.ResponseInit)
      : Reflect.get(target, key),
});

/** The SDK's `Headers`: {@link NodeHeaders} inside a Node transport request, the global one anywhere else. */
export const Headers = new Proxy(NodeHeaders, {
  construct: (_, args: [HeadersInput?]) =>
    nodeResponses.getStore() ? new NodeHeaders(...args) : new globalThis.Headers(args[0] as HeadersInit),
  get: (target, key) =>
    key === Symbol.hasInstance
      ? (value: unknown) => value instanceof NodeHeaders || isGlobalHeaders(value)
      : Reflect.get(target, key),
});

// A value from outside the Node transport is a global Headers only if Node's fetch implementation is already loaded
function isGlobalHeaders(value: unknown): boolean {
  return (
    isHeadersLike(value) &&
    !(value instanceof NodeHeaders) &&
    Object.prototype.toString.call(value) === '[object Headers]'
  );
}
