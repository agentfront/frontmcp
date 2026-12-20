/**
 * A server on the stateless HTTP transport (`transport.protocol: 'stateless-api'`) with tasks. Public by default;
 * with `IDP_PROVIDER_URL` set it takes bearer tokens of that provider (transparent auth).
 */
import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'slow_echo',
  inputSchema: { label: z.string(), delayMs: z.number().int().min(0).max(5_000) },
  execution: { taskSupport: 'optional' },
})
class SlowEchoTool extends ToolContext {
  async execute({ label, delayMs }: { label: string; delayMs: number }) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { label };
  }
}

@App({ id: 'stateless', name: 'Stateless', tools: [SlowEchoTool] })
class StatelessApp {}

const port = Number.parseInt(process.env['PORT'] ?? '3152', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'];

const auth = idpProviderUrl
  ? {
      mode: 'transparent' as const,
      provider: idpProviderUrl,
      providerConfig: { name: 'mock-idp', dcrEnabled: false },
      expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl,
      requiredScopes: [],
      allowAnonymous: false,
    }
  : { mode: 'public' as const };

@FrontMcp({
  info: { name: 'Demo E2E Stateless', version: '0.1.0' },
  apps: [StatelessApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth,
  transport: { protocol: 'stateless-api' },
  tasks: { enabled: true, defaultPollIntervalMs: 200 },
})
export default class Server {}
