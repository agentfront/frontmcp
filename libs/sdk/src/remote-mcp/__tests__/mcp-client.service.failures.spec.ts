import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { PublicMcpError } from '../../errors';
import { remoteUrlForLog } from '../../utils/remote-url';
import { McpClientService } from '../mcp-client.service';
import type { McpRemoteAuthConfig } from '../mcp-client.types';

const PAGE = '<h1>Maintenance until noon</h1>';
const LISTS: Record<string, unknown> = {
  'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
  'prompts/list': { prompts: [{ name: 'greet' }] },
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
};
const CALLS = ['tools/call', 'resources/read', 'prompts/get'];

/** A remote on Streamable HTTP that gives every call the answer of `answer`. */
function remoteAnswering(answer: (id: unknown) => Response): void {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (id === undefined) return new Response(null, { status: 202 });
    if (CALLS.includes(method)) return answer(id);
    const capabilities = { tools: {}, prompts: {}, resources: {} };
    const opened = { protocolVersion: '2025-06-18', capabilities, serverInfo: { name: 'u', version: '1' } };
    return Response.json({ jsonrpc: '2.0', id, result: LISTS[method] ?? opened });
  });
}

describe('McpClientService: the failures of a remote', () => {
  let service: McpClientService;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    logger = createMockLogger();
    service = new McpClientService(logger as never, { enableRetry: false });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  const connect = (auth?: McpRemoteAuthConfig) =>
    service.connect({
      appId: 'crm',
      name: 'crm',
      transportType: 'http',
      url: 'http://127.0.0.1:9/mcp',
      transportOptions: { fallbackToSSE: false },
      auth,
    });

  const calls: Array<[string, () => Promise<unknown>, string]> = [
    ['tool', () => service.callTool('crm', 'echo', {}), 'Remote tool "echo" on "crm" failed'],
    ['resource', () => service.readResource('crm', 'crm://a'), 'Remote resource "crm://a" on "crm" read failed'],
    ['prompt', () => service.getPrompt('crm', 'greet', {}), 'Remote prompt "greet" on "crm" get failed'],
  ];

  it.each(calls)(
    'names the failed %s, and writes the answer of the remote to the log',
    async (_kind, call, message) => {
      remoteAnswering(() => new Response(PAGE, { status: 502 }));
      await connect();

      await expect(call()).rejects.toThrow(expect.objectContaining({ message }));
      expect(logger.warn).toHaveBeenCalledWith(message, { cause: expect.stringContaining(PAGE) });
    },
  );

  it.each(calls)('passes on what a remote says of the parameters of a %s', async (_kind, call, message) => {
    const error = { code: -32602, message: 'city must be a name' };
    remoteAnswering((id) => Response.json({ jsonrpc: '2.0', id, error }));
    await connect();

    await expect(call()).rejects.toThrow(new RegExp(`^${message}: .*city must be a name$`));
  });

  it('passes on the text of a PublicMcpError the remoteAuth mapper throws, and writes any other to the log', async () => {
    remoteAnswering(() => new Response(null, { status: 500 }));
    let failure: Error = new PublicMcpError('Connect the CRM first');
    await connect({ mode: 'mapped', mapper: () => Promise.reject(failure) });
    const refused = 'Authentication failed for remote server "crm": the remoteAuth mapper failed';

    await expect(service.callTool('crm', 'echo', {})).rejects.toThrow(`${refused}: Connect the CRM first`);

    failure = new Error('the key store did not answer');
    await expect(service.callTool('crm', 'echo', {})).rejects.toThrow(expect.objectContaining({ message: refused }));
    expect(logger.warn).toHaveBeenCalledWith('The remoteAuth mapper of crm failed: the key store did not answer');
  });
});

describe('remoteUrlForLog', () => {
  it.each([
    ['https://crm.example/mcp', 'https://crm.example/mcp'],
    ['https://crm.example/mcp?region=eu#top', 'https://crm.example/mcp'],
    ['https://crm.example#top?region=eu', 'https://crm.example'],
    ['https://ada:pass@crm.example:8443/a@b', 'https://crm.example:8443/a@b'],
  ])('%s is written as %s', (url, written) => {
    expect(remoteUrlForLog(url)).toBe(written);
  });
});
