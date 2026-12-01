// A server with future.builtInHost, loaded from the built @frontmcp/sdk as a project installs it.
const { z } = require('@frontmcp/lazy-zod');
const { app, FrontMcpInstance, LogLevel, tool } = require('@frontmcp/sdk');

const echoTool = tool({ name: 'echo', inputSchema: { text: z.string() } })((input) => ({ echoed: input.text }));

const answerValues = (req, res) => res.status(200).json({ params: { ...req.params }, query: { ...req.query } });
const setCookie = (_req, res) => res.cookie('visited', 'yes').end();

void FrontMcpInstance.bootstrap({
  info: { name: 'Demo E2E Built-in Host', version: '0.1.0' },
  apps: [app({ id: 'echo', name: 'Echo', tools: [echoTool] })],
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  future: { builtInHost: true },
  http: {
    port: Number(process.env.PORT),
    routes: [
      { method: 'GET', path: '/values/:id', handler: answerValues },
      { method: 'GET', path: '/express-member', handler: setCookie },
    ],
  },
});
