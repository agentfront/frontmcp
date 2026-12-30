/**
 * Stdio entrypoint whose caller identity comes from the environment (`auth.stdio`).
 * STDIO_IDENTITY picks the form: 'env' verifies FRONTMCP_STDIO_TOKEN against IDENTITY_JWKS (transparent mode),
 * 'static' verifies it as the bare x-api-key value STATIC_TOKEN names (static mode), 'os-user' names the OS user
 * (public mode), 'function' builds claims from CLI_USER and CLI_ROLES (public mode).
 */
import { FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { IdentityApp } from './apps/identity';

const IDENTITY_PROVIDER = 'https://idp.stdio.example.test';
const IDENTITY_AUDIENCE = 'https://stdio.example.test/mcp';

function authConfig() {
  const identity = process.env['STDIO_IDENTITY'];
  if (identity === 'env') {
    return {
      mode: 'transparent' as const,
      provider: IDENTITY_PROVIDER,
      providerConfig: { jwks: JSON.parse(process.env['IDENTITY_JWKS'] ?? '{"keys":[]}') },
      expectedAudience: IDENTITY_AUDIENCE,
      tenant: 'org',
      stdio: { identity: 'env' as const },
    };
  }
  if (identity === 'static') {
    return {
      mode: 'static' as const,
      tokens: [process.env['STATIC_TOKEN'] ?? ''],
      header: 'x-api-key',
      scheme: '',
      stdio: { identity: 'env' as const },
    };
  }
  if (identity === 'os-user') return { mode: 'public' as const, stdio: { identity: 'os-user' as const } };
  return {
    mode: 'public' as const,
    stdio: {
      identity: (env: Readonly<Record<string, string | undefined>>) =>
        env['CLI_USER'] ? { sub: `cli:${env['CLI_USER']}`, roles: (env['CLI_ROLES'] ?? '').split(',') } : undefined,
    },
  };
}

FrontMcpInstance.runStdio({
  info: { name: 'Stdio Identity E2E', version: '0.1.0' },
  apps: [IdentityApp],
  logging: { level: LogLevel.Warn },
  auth: authConfig(),
  authorities: {
    claimsMapping: { roles: 'roles' },
    profiles: { admin: { roles: { any: ['admin'] } } },
  },
}).catch((err) => {
  console.error('Failed to start stdio server:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
