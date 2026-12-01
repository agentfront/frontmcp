import { LogLevel, type FrontMcpConfigInput } from '@frontmcp/sdk';

import { GreetingService } from '../nest/greeting.service';
import { GreetingApp } from './greeting.app';

const SHUTDOWN_PROBE = Symbol('ShutdownProbe');

const idpProviderUrl = process.env['IDP_PROVIDER_URL'];

const auth: FrontMcpConfigInput['auth'] = idpProviderUrl
  ? {
      mode: 'transparent',
      provider: idpProviderUrl,
      providerConfig: { name: 'mock-idp', dcrEnabled: false },
      expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? idpProviderUrl,
      requiredScopes: [],
      allowAnonymous: false,
    }
  : { mode: 'public' };

/** The FrontMCP server, holding the Nest application's GreetingService under its own class. */
export function frontMcpConfig(greetings: GreetingService): FrontMcpConfigInput {
  return {
    info: { name: 'Demo E2E NestJS', version: '0.1.0' },
    apps: [GreetingApp],
    providers: [
      { provide: GreetingService, useValue: greetings },
      {
        provide: SHUTDOWN_PROBE,
        useValue: { onShutdown: () => console.log('[demo-e2e-nestjs] FrontMCP onShutdown ran') },
      },
    ],
    logging: { level: LogLevel.Warn },
    auth,
    http: {
      entryPath: '/mcp',
      routes: [
        {
          method: 'POST',
          path: '/webhooks/echo',
          fetch: async (request: Request) =>
            new Response(await request.text(), { headers: { 'content-type': 'text/plain' } }),
        },
      ],
    },
  };
}
