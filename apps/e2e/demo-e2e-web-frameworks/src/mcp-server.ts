import { app, FrontMcpInstance, LogLevel, tool, z, type HttpRouteConfig, type WebFetchHandler } from '@frontmcp/sdk';

const addTool = tool({
  name: 'add',
  description: 'Add two numbers',
  inputSchema: { a: z.number(), b: z.number() },
  outputSchema: { sum: z.number() },
})(({ a, b }) => ({ sum: a + b }));

const routes: HttpRouteConfig[] = [
  { method: 'GET', path: '/mcp/status', fetch: () => Response.json({ status: 'ok' }) },
  {
    method: 'GET',
    path: '/mcp/me',
    auth: true,
    fetch: (_request, { authSession }) => Response.json({ sub: authSession?.user.sub }),
  },
];

let fetchHandler: Promise<WebFetchHandler> | undefined;

/** The FrontMCP server every framework mounts, built on its first request. */
export async function handleMcpRequest(request: Request): Promise<Response> {
  fetchHandler ??= FrontMcpInstance.createFetchHandler({
    info: { name: 'web-frameworks-demo', version: '1.0.0' },
    apps: [app({ name: 'Calculator', tools: [addTool] })],
    http: { entryPath: '/mcp', routes },
    logging: { level: LogLevel.Warn },
    auth: {
      mode: 'transparent',
      provider: process.env['IDP_PROVIDER_URL'] ?? 'https://idp.example.com',
      expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'],
    },
  }).catch((error: unknown) => {
    fetchHandler = undefined;
    throw error;
  });
  const handle = await fetchHandler;
  return handle(request);
}
