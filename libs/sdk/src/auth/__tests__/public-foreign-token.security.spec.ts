/**
 * A public server and a bearer that is a JWT it does not verify (signed by another issuer). By default
 * (`foreignTokens: 'auto'`, BC2-023) it is served as an anonymous caller when the server admits anonymous callers,
 * exactly as a request without a token: the JWT's own claims (roles, scopes, subject) count for nothing, and what
 * `publicAccess` keeps from anonymous callers stays refused. A server whose `publicAccess` admits no tool and no prompt
 * answers 401 with `WWW-Authenticate`. `'reject'` and `'anonymous'` keep their fixed answers.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { anonymous: this.auth.isAnonymous, scopes: this.auth.scopes, roles: this.auth.roles };
  }
}

@Tool({ name: 'delete_ticket', inputSchema: {} })
class DeleteTicketTool extends ToolContext {
  async execute() {
    return 'deleted';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool, DeleteTicketTool] })
class DeskApp {}

const ORIGIN = 'https://desk.example.com';
const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

async function publicServer(extra: Record<string, unknown> = {}): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    auth: { mode: 'public', publicAccess: { tools: ['whoami'], prompts: [] }, ...extra },
  } as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

/** The JSON-RPC message of a response, whether it came as JSON or as one SSE event. */
async function messageOf(response: Response): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const text = await response.text();
  const data = text.trimStart().startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('');
  return JSON.parse(data);
}

/** A session that sends `bearer` with every request. */
function session(server: TestFetchServer, bearer: string) {
  let id = 0;
  let sessionId = '';
  return async (method: string, params: Record<string, unknown> = {}) => {
    const response = await server.handler(
      new Request(`${ORIGIN}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${bearer}`,
          ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      }),
    );
    sessionId ||= response.headers.get('mcp-session-id') ?? '';
    return response;
  };
}

const INITIALIZE = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } };

describe('a public server and a JWT it does not verify', () => {
  let foreign: TestJwtIssuer;
  let token: string;

  beforeAll(async () => {
    foreign = await createTestJwtIssuer('https://other-issuer.example.com');
    token = await foreign.sign({ roles: ['admin'], scope: 'tickets:delete' }, 'user-from-elsewhere');
  });

  /** An anonymous caller's session: whoami listed and served without the JWT's claims, delete_ticket refused. */
  async function expectServedAnonymously(server: TestFetchServer) {
    const send = session(server, token);

    const initialized = await send('initialize', INITIALIZE);
    const tools = await messageOf(await send('tools/list'));
    const whoami = await messageOf(await send('tools/call', { name: 'whoami', arguments: {} }));
    const refused = await messageOf(await send('tools/call', { name: 'delete_ticket', arguments: {} }));

    expect(initialized.status).toBe(200);
    expect((tools.result?.['tools'] as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['whoami']);
    expect(whoami.result?.['structuredContent']).toEqual({ anonymous: true, scopes: ['anonymous'], roles: [] });
    expect(JSON.stringify(refused)).toContain('not available to anonymous callers');
  }

  it('serves it as an anonymous caller by default, with nothing the JWT claims', async () => {
    await expectServedAnonymously(await publicServer());
  });

  it("serves it as an anonymous caller with foreignTokens: 'anonymous'", async () => {
    await expectServedAnonymously(await publicServer({ foreignTokens: 'anonymous' }));
  });

  it('refuses it with 401 and WWW-Authenticate by default when publicAccess admits no tool and no prompt', async () => {
    const server = await publicServer({ publicAccess: { tools: [], prompts: [] } });

    const response = await session(server, token)('initialize', INITIALIZE);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  it("refuses it with 401 and WWW-Authenticate when foreignTokens is 'reject'", async () => {
    const response = await session(await publicServer({ foreignTokens: 'reject' }), token)('initialize', INITIALIZE);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('refuses a foreignTokens value other than auto, reject or anonymous at startup', async () => {
    await expect(publicServer({ foreignTokens: 'trust' })).rejects.toThrow();
  });
});
