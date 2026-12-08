// The built-in host under a per-caller throttle.global, as a production server gets by default.
const { z } = require('@frontmcp/lazy-zod');
const { app, FrontMcpInstance, LogLevel, tool } = require('@frontmcp/sdk');

const echoTool = tool({ name: 'echo', inputSchema: { text: z.string() } })((input) => ({ echoed: input.text }));

void FrontMcpInstance.bootstrap({
  info: { name: 'Demo E2E Throttled Host', version: '0.1.0' },
  apps: [app({ id: 'echo', name: 'Echo', tools: [echoTool] })],
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  throttle: { enabled: true, global: { maxRequests: 3, windowMs: 60_000, partitionBy: 'caller' } },
  http: { port: Number(process.env.PORT) },
});
