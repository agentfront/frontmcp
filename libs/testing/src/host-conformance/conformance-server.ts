/**
 * @file conformance-server.ts
 * @description A FrontMCP server served on the host under test, and the requests the conformance cases send to it
 */

import * as http from 'node:http';

import { z } from '@frontmcp/lazy-zod';
import {
  app,
  FrontMcpInstance,
  frontMcpMetadataSchema,
  LogLevel,
  tool,
  type FrontMcpConfigInput,
  type FrontMcpServer,
  type HostAdapterOptions,
  type HttpRouteConfig,
  type ServerRequest,
  type ServerResponse,
} from '@frontmcp/sdk';

import { reservePort } from '../server/port-registry';

/** The Host every case sends unless it tests the Host check. */
export const CONFORMANCE_HOST = 'conformance.test';
/** The one Origin the server allows, for CORS and the Origin check. */
export const CONFORMANCE_ORIGIN = 'https://app.conformance.test';
/** `http.bodyLimit` of the server under test, in bytes. */
export const CONFORMANCE_BODY_LIMIT = 1024;
/** The MCP endpoint. */
export const CONFORMANCE_MCP_PATH = '/mcp';
/** The custom header `http.securityHeaders` asks every answer to carry. */
export const CONFORMANCE_CUSTOM_HEADER = { name: 'x-conformance-policy', value: 'strict' };

/** How long a streamed answer waits for the client to read its first chunk before it ends anyway. */
const STREAM_RELEASE_FALLBACK_MS = 2_000;

export interface ConformanceRequest {
  method?: string;
  path: string;
  /** Sent as is; `host` defaults to {@link CONFORMANCE_HOST}. */
  headers?: Record<string, string>;
  /** Sent with a Content-Length; an array is sent chunked, one write per entry. */
  body?: string | Buffer | Array<string | Buffer>;
  /** Called with the first chunk of the answer's body, before the rest arrives. */
  onFirstChunk?: (chunk: string) => void;
}

export interface ConformanceAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export type SendRequest = (request: ConformanceRequest) => Promise<ConformanceAnswer>;

/** Sends a request to a listener on 127.0.0.1 and reads the whole answer. */
export function sendTo(port: number, request: ConformanceRequest): Promise<ConformanceAnswer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { host: CONFORMANCE_HOST, ...request.headers };
    const chunks = request.body === undefined ? [] : [request.body].flat();
    if (request.body !== undefined && !Array.isArray(request.body)) {
      headers['content-length'] = Buffer.byteLength(request.body);
    }
    const outgoing = http.request(
      { host: '127.0.0.1', port, method: request.method ?? 'GET', path: request.path, headers, agent: false },
      (response) => {
        const received: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          if (received.length === 0) request.onFirstChunk?.(chunk.toString('utf8'));
          received.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(received).toString('utf8'),
          }),
        );
      },
    );
    outgoing.on('error', reject);
    for (const chunk of chunks) outgoing.write(chunk);
    outgoing.end();
  });
}

export interface OpenStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Whether the answer ended within `ms` milliseconds; the stream is closed either way. */
  endsWithin(ms: number): Promise<boolean>;
}

/** Opens a request whose answer is a stream, and resolves once its headers arrive. */
export function openStreamOn(port: number, request: ConformanceRequest): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const headers = { host: CONFORMANCE_HOST, ...request.headers };
    const outgoing = http.request(
      { host: '127.0.0.1', port, method: request.method ?? 'GET', path: request.path, headers, agent: false },
      (response) => {
        let ended = false;
        response.on('end', () => (ended = true));
        response.on('error', () => undefined);
        response.resume();
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          endsWithin: async (ms) => {
            await new Promise((wait) => setTimeout(wait, ms));
            outgoing.destroy();
            return ended;
          },
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

/** What a `(req, res)` route saw: the values the host parsed for FrontMCP. */
function parsedValues(request: ServerRequest) {
  return {
    params: { ...request.params },
    query: { ...request.query },
    body: request.body ?? null,
    bodyBytes: request.bodyBytes?.length ?? null,
  };
}

const answerWithParsedValues = (request: ServerRequest, response: ServerResponse) => {
  response.status(200).json(parsedValues(request));
};

const answerWithParams = (request: ServerRequest, response: ServerResponse) => {
  response.status(200).json({ params: { ...request.params } });
};

/** Waits for the client to read the first chunk of a stream, or for the fallback. */
class StreamRelease {
  private release: () => void = () => undefined;

  wait(): Promise<void> {
    return new Promise((resolve) => {
      const fallback = setTimeout(resolve, STREAM_RELEASE_FALLBACK_MS);
      this.release = () => {
        clearTimeout(fallback);
        resolve();
      };
    });
  }

  firstChunkRead(): void {
    this.release();
  }
}

function conformanceRoutes(streamRelease: StreamRelease): HttpRouteConfig[] {
  const encoder = new TextEncoder();
  return [
    { method: 'GET', path: '/conformance/values', handler: answerWithParsedValues },
    { method: 'POST', path: '/conformance/values', handler: answerWithParsedValues },
    { method: 'GET', path: '/conformance/items/:id', handler: answerWithParams },
    { method: 'GET', path: '/conformance/items/:id/parts/:part', handler: answerWithParams },
    {
      method: 'GET',
      path: '/conformance/fail',
      handler: () => {
        throw new Error('conformance handler failed');
      },
    },
    {
      method: 'GET',
      path: '/conformance/web/files/:id',
      fetch: (request, { params }) => Response.json({ id: params['id'], url: request.url }),
    },
    {
      method: 'POST',
      path: '/conformance/web/echo',
      fetch: async (request) => new Response(await request.text(), { headers: { 'content-type': 'text/plain' } }),
    },
    {
      method: 'GET',
      path: '/conformance/web/cookies',
      fetch: () => {
        const headers = new Headers();
        headers.append('set-cookie', 'first=1');
        headers.append('set-cookie', 'second=2');
        return new Response(null, { status: 204, headers });
      },
    },
    {
      method: 'GET',
      path: '/conformance/web/events',
      fetch: () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('data: first\n\n'));
            await streamRelease.wait();
            controller.enqueue(encoder.encode('data: second\n\n'));
            controller.close();
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      },
    },
  ];
}

/** The app with the one tool the MCP cases call; built on start, so importing the package builds nothing. */
function conformanceApp() {
  const echoTool = tool({ name: 'conformance_echo', inputSchema: { text: z.string() } })((input) => ({
    echoed: input.text,
  }));
  return app({ id: 'conformance', name: 'Conformance', tools: [echoTool] });
}

/** Builds the host under test from the options FrontMCP resolved for it. */
export type ConformanceHostFactory = (options: HostAdapterOptions) => FrontMcpServer;

/** A FrontMCP server on the host under test, listening on a port of its own. */
export class ConformanceServer {
  private instance?: FrontMcpInstance;
  private releasePort: () => Promise<void> = async () => undefined;
  private readonly streamRelease = new StreamRelease();
  /** The host the factory built; set once started. */
  host?: FrontMcpServer;
  port = 0;

  constructor(private readonly createHost: ConformanceHostFactory) {}

  async start(): Promise<void> {
    const reservation = await reservePort('host-conformance');
    this.port = reservation.port;
    this.releasePort = reservation.release;
    await reservation.releaseSocket();
    const config: FrontMcpConfigInput = {
      info: { name: 'host-conformance', version: '1.0.0' },
      apps: [conformanceApp()],
      logging: { level: LogLevel.Off },
      auth: { mode: 'public' },
      http: {
        port: this.port,
        entryPath: CONFORMANCE_MCP_PATH,
        bodyLimit: CONFORMANCE_BODY_LIMIT,
        cors: { origin: [CONFORMANCE_ORIGIN] },
        security: {
          bindAddress: '127.0.0.1',
          dnsRebindingProtection: {
            enabled: true,
            allowedHosts: [CONFORMANCE_HOST],
            allowedOrigins: [CONFORMANCE_ORIGIN],
          },
        },
        securityHeaders: { custom: { [CONFORMANCE_CUSTOM_HEADER.name]: CONFORMANCE_CUSTOM_HEADER.value } },
        routes: conformanceRoutes(this.streamRelease),
        hostFactory: (_config, hostOptions) => {
          this.host = this.createHost(hostOptions);
          return this.host;
        },
      },
    } as FrontMcpConfigInput;
    this.instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(config));
    try {
      await this.instance.ready;
      await this.instance.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  send: SendRequest = (request) => sendTo(this.port, request);

  openStream = (request: ConformanceRequest): Promise<OpenStream> => openStreamOn(this.port, request);

  /** Lets the streamed fetch route write its second chunk. */
  firstChunkRead = (): void => this.streamRelease.firstChunkRead();

  async stop(): Promise<void> {
    const releasePort = this.releasePort;
    this.releasePort = async () => undefined;
    try {
      await this.instance?.shutdown();
    } finally {
      await releasePort();
    }
  }
}
