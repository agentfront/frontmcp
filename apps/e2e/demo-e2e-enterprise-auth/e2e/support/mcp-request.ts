/** The sign-in extension for machines. */
export const MACHINES = 'io.modelcontextprotocol/oauth-client-credentials';
/** The sign-in extension for people an identity provider names. */
export const ENTERPRISE = 'io.modelcontextprotocol/enterprise-managed-authorization';

/** One JSON-RPC request to an MCP server, without a client library. */
interface McpRequest {
  method: 'initialize' | 'server/discover';
  token?: string;
}

const PARAMS = {
  initialize: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'enterprise-auth-e2e', version: '1.0.0' },
  },
  'server/discover': {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
};

/** The sign-in extensions a server announces: its answer to `initialize`, and to `server/discover`. */
export async function announcedAt(url: string, token?: string): Promise<Record<string, unknown>[]> {
  const answers: Record<string, unknown>[] = [];
  for (const method of ['initialize', 'server/discover'] as const) {
    const extensions = Object.entries(await announcedExtensions(url, { method, token }));
    answers.push(Object.fromEntries(extensions.filter(([id]) => id === MACHINES || id === ENTERPRISE)));
  }
  return answers;
}

async function announcedExtensions(url: string, { method, token }: McpRequest): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method === 'server/discover' && { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }),
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: PARAMS[method] }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} answered ${response.status}: ${text}`);
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  const answer = JSON.parse(data ? data.slice('data:'.length) : text) as {
    result?: { capabilities?: { extensions?: Record<string, unknown> } };
  };
  if (!answer.result) throw new Error(`${method} failed: ${text}`);
  return answer.result.capabilities?.extensions ?? {};
}
