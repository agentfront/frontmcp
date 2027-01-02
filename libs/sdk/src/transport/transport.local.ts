import { type RequestId } from '@frontmcp/protocol';

import { type ServerResponse } from '../common';
import { MethodNotImplementedError, UnsupportedTransportTypeError } from '../errors/transport.errors';
import { type Scope } from '../scope';
import { type AuthenticatedServerRequest } from '../server/server.types';
import { type LocalTransportAdapter, type SupportedTransport } from './adapters/transport.local.adapter';
import { TransportSSEAdapter } from './adapters/transport.sse.adapter';
import { TransportStreamableHttpAdapter } from './adapters/transport.streamable-http.adapter';
import { mcpRefusal, requestIdOf } from './mcp-refusal';
import { type Transporter, type TransportKey, type TransportType } from './transport.types';

/** Answer a request the transport failed with its refusal, headers first (a 401 keeps its `WWW-Authenticate`). */
function sendRefusal(error: unknown, req: AuthenticatedServerRequest, res: ServerResponse): void {
  const refusal = mcpRefusal(error, { id: requestIdOf(req.body) });
  for (const [name, value] of Object.entries(refusal.headers ?? {})) res.setHeader(name, value);
  res.status(refusal.status).json(refusal.body);
}

export class LocalTransporter implements Transporter {
  readonly type: TransportType;
  readonly tokenHash: string;
  readonly sessionId: string;

  private adapter: LocalTransportAdapter<SupportedTransport>;

  constructor(
    scope: Scope,
    key: TransportKey,
    res: ServerResponse,
    private readonly onDispose?: () => void,
  ) {
    this.type = key.type;
    this.tokenHash = key.tokenHash;

    const defaultOnDispose = () => {
      /* empty */
    };

    switch (this.type) {
      case 'sse':
        this.adapter = new TransportSSEAdapter(scope, key, onDispose ?? defaultOnDispose, res);
        break;
      case 'streamable-http':
      case 'stateless-http':
        // Both streamable-http and stateless-http use the same underlying adapter
        // The difference is in how the transport is managed (singleton vs per-session)
        this.adapter = new TransportStreamableHttpAdapter(scope, key, onDispose ?? defaultOnDispose, res);
        break;
      default:
        throw new UnsupportedTransportTypeError(this.type);
    }
  }

  ping(timeoutMs?: number): Promise<boolean> {
    throw new MethodNotImplementedError('LocalTransporter', 'ping');
  }

  async handleRequest(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    try {
      await this.adapter.handleRequest(req, res);
    } catch (err) {
      // Use safe logging to avoid Node.js 24 util.inspect bug with Zod errors
      console.error('MCP POST error:', err instanceof Error ? err.message : 'Unknown error');
      sendRefusal(err, req, res);
    }
  }

  /** Run a widget's `ui/callServerTool` call on its connection, with a signal that ends it with the session or on cancel. */
  runWidgetCall<T>(requestId: RequestId, call: (signal?: AbortSignal, transport?: object) => Promise<T>): Promise<T> {
    return this.adapter instanceof TransportStreamableHttpAdapter
      ? this.adapter.runWidgetCall(requestId, call)
      : call();
  }

  async ready(): Promise<void> {
    return this.adapter.ready;
  }

  async initialize(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    try {
      await this.adapter.ready;
      return this.adapter.initialize(req, res);
    } catch (err) {
      // Use safe logging to avoid Node.js 24 util.inspect bug with Zod errors
      console.error('MCP POST error:', err instanceof Error ? err.message : 'Unknown error');
      sendRefusal(err, req, res);
    }
  }

  /** Whether the session was initialized here, or got another request. */
  get hasBegun(): boolean {
    return this.adapter.hasBegun;
  }

  get isInitializeRefused(): boolean {
    return this.adapter.isInitializeRefused;
  }

  get isInitialized(): boolean {
    return this.adapter.isInitialized;
  }

  get hasOpenStreams(): boolean {
    return this.adapter.hasOpenStreams;
  }

  /**
   * Marks this transport as pre-initialized for session recreation.
   * This is needed when recreating a transport from Redis because the
   * original initialize request was processed by a different transport instance.
   */
  markAsInitialized(): void {
    this.adapter.markAsInitialized();
  }

  resetForReinitialization(): void {
    this.adapter.resetForReinitialization();
  }

  reregisterServer(): void {
    this.adapter.reregisterServer();
  }

  async destroy(reason?: string): Promise<void> {
    try {
      await this.adapter.destroy(reason);
    } finally {
      this.onDispose?.();
    }
  }
}
