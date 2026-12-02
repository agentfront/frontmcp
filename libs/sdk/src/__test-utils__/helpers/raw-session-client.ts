import type { JSONRPCMessage, Transport } from '@frontmcp/protocol';

export type RawJsonRpcReply = {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

/** A session-era MCP client that sends requests as given and returns the replies as they are on the wire. */
export class RawSessionClient {
  private nextId = 1;
  private readonly waiting = new Map<number, (reply: RawJsonRpcReply) => void>();

  constructor(private readonly transport: Transport) {
    transport.onmessage = (message) => {
      const reply = message as RawJsonRpcReply & { id?: number };
      if (reply.id === undefined) return;
      this.waiting.get(reply.id)?.(reply);
      this.waiting.delete(reply.id);
    };
  }

  async initialize(protocolVersion = '2025-11-25'): Promise<RawJsonRpcReply> {
    await this.transport.start();
    const reply = await this.request('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'raw-session-client', version: '1.0.0' },
    });
    await this.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return reply;
  }

  request(method: string, params?: Record<string, unknown>): Promise<RawJsonRpcReply> {
    const id = this.nextId++;
    const reply = new Promise<RawJsonRpcReply>((resolve, reject) => {
      this.waiting.set(id, resolve);
      // A request the transport fails to send has no reply to wait for
      this.transport
        .send({ jsonrpc: '2.0', id, method, ...(params && { params }) } as JSONRPCMessage)
        .catch((error) => {
          this.waiting.delete(id);
          reject(error);
        });
    });
    return reply;
  }
}
