import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '50343', 10);
const issuer = process.env['GUARD_E2E_ISSUER'] ?? 'https://auth.guard-e2e.test';
const partnerIssuer = process.env['GUARD_E2E_PARTNER_ISSUER'] ?? 'https://partner.guard-e2e.test';
const jwks = JSON.parse(process.env['GUARD_E2E_JWKS'] ?? '{"keys":[]}');

const inputSchema = {
  message: z.string().default('hello'),
};

type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'per-user-limited',
  description: 'An echo tool each user may call twice a minute',
  inputSchema,
  rateLimit: { maxRequests: 2, windowMs: 60_000, partitionBy: 'userId' },
})
class PerUserLimitedTool extends ToolContext {
  async execute(input: Input) {
    return { echo: input.message };
  }
}

@App({ name: 'guard', tools: [PerUserLimitedTool] })
class PerUserGuardApp {}

@FrontMcp({
  info: { name: 'Demo E2E Guard (two issuers)', version: '0.1.0' },
  apps: [PerUserGuardApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: issuer,
    providerConfig: { jwks, additionalIssuers: [partnerIssuer] },
    requireAudience: false,
  },
  throttle: { enabled: true },
})
export default class Server {}
