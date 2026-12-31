import {
  Client,
  StreamableHTTPClientTransport,
  type ClientCapabilities,
  type OAuthClientProvider,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/client';

import { accessTokenOf, type TokenAnswer } from './mcp-server';

/** Who the server says is calling. */
export interface Caller {
  sub: string;
  principal: string | null;
  clientId: string | null;
  scopes: string[];
  tenant: string | null;
}

/** Connect with the official client, run `use`, and disconnect. */
export async function withMcpClient<T>(
  url: string,
  options: StreamableHTTPClientTransportOptions,
  use: (client: Client) => Promise<T>,
  capabilities: ClientCapabilities = {},
): Promise<T> {
  const client = new Client({ name: 'enterprise-auth-e2e', version: '1.0.0' }, { capabilities });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), options));
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

/** The JSON a tool answers. */
export async function callTool<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content;
  if (result.isError || content?.type !== 'text') throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  return JSON.parse(content.text) as T;
}

/** The caller the server sees when the official client signs in with this provider, or brings the token of an answer. */
export function whoami(url: string, signIn: OAuthClientProvider | TokenAnswer): Promise<Caller> {
  const authProvider = 'body' in signIn ? { token: async () => accessTokenOf(signIn) } : signIn;
  return withMcpClient(url, { authProvider }, (client) => callTool<Caller>(client, 'whoami'));
}
