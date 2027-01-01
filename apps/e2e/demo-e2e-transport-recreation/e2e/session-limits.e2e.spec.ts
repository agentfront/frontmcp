/** `transport.sessions.maxSessions` counts Streamable HTTP sessions and legacy SSE streams together. */
import { expect, TestServer } from '@frontmcp/testing';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
};

describe('the session limit of a server with legacy SSE clients', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-transport-recreation/src/main.session-limits.ts',
      project: 'demo-e2e-transport-recreation',
    });
  });

  afterAll(async () => {
    await server?.stop();
  });

  async function openStream(): Promise<{ status: number; close(): void }> {
    const abort = new AbortController();
    const response = await fetch(`${server.info.baseUrl}/sse`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    });
    return { status: response.status, close: () => abort.abort() };
  }

  async function initialize(): Promise<number> {
    const response = await fetch(`${server.info.baseUrl}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INITIALIZE),
    });
    await response.text();
    return response.status;
  }

  it('answers 503 past the limit, to a stream and to an initialize, until a stream closes', async () => {
    const first = await openStream();
    const second = await openStream();
    expect([first.status, second.status]).toEqual([200, 200]);

    const third = await openStream();
    expect(third.status).toBe(503);
    expect(await initialize()).toBe(503);

    first.close();
    let status = 503;
    for (const deadline = Date.now() + 5_000; status === 503 && Date.now() < deadline;) {
      status = await initialize();
      if (status === 503) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(status).toBe(200);
    second.close();
  });
});
