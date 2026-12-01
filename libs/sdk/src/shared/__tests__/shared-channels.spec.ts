/** The stdio bridge's 2026-07-28 constants; the sessions on real shared servers run in demo-e2e-shared-server. */
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import { createHttpUpstream, type JsonRpcFrame } from '@frontmcp/utils';

import {
  INITIALIZE_PROTOCOL_VERSIONS,
  PROTOCOL_20260728_ONLY_METHODS,
  unsupportedProtocolVersionError,
} from '../../transport/mcp-20260728';

describe('the 2026-07-28 constants of the stdio bridge', () => {
  const supportedVersions = [PROTOCOL_2026_07_28, ...INITIALIZE_PROTOCOL_VERSIONS];
  const channelServer: typeof fetch = async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as JsonRpcFrame;
    const result = { supportedVersions, capabilities: { experimental: { 'claude/channel': {} } } };
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  };

  /** What the bridge answers a client frame for a server that pushes channels. */
  async function bridged(frame: JsonRpcFrame): Promise<JsonRpcFrame[]> {
    const frames: JsonRpcFrame[] = [];
    const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), reloadEvent: jest.fn() };
    const upstream = createHttpUpstream({
      url: 'http://localhost/',
      fetch: channelServer,
      log: { ...log, path: undefined, close: async () => undefined },
      onFrame: (answer) => void frames.push(answer),
      claudeCodeChannels: true,
    });
    await upstream.send(frame);
    await upstream.close();
    return frames;
  }

  it('declines a request that declares a revision in its _meta with the error the SDK gives over stdio', async () => {
    const params = { _meta: { [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28 } };

    expect(await bridged({ jsonrpc: '2.0', id: 1, method: 'tools/list', params })).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: unsupportedProtocolVersionError(PROTOCOL_2026_07_28, INITIALIZE_PROTOCOL_VERSIONS),
      },
    ]);
  });

  it.each(PROTOCOL_20260728_ONLY_METHODS)('declines %s, which exists only in 2026-07-28', async (method) => {
    const [answer] = await bridged({ jsonrpc: '2.0', id: 1, method });

    expect(answer.error).toEqual(unsupportedProtocolVersionError(PROTOCOL_2026_07_28, INITIALIZE_PROTOCOL_VERSIONS));
  });
});
