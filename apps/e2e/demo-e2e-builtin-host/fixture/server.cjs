// A server on the built-in host (no hostFactory), loaded from the built @frontmcp/sdk as a project installs it.
const { z } = require('@frontmcp/lazy-zod');
const { app, FrontMcpInstance, LogLevel, tool } = require('@frontmcp/sdk');

const echoTool = tool({ name: 'echo', inputSchema: { text: z.string() } })((input) => ({ echoed: input.text }));

const answerValues = (req, res) => res.status(200).json({ params: { ...req.params }, query: { ...req.query } });
const setCookie = (_req, res) => res.cookie('visited', 'yes').end();
const readForm = (req, res) => res.status(200).json({ body: req.body });

void FrontMcpInstance.bootstrap({
  info: { name: 'Demo E2E Built-in Host', version: '0.1.0' },
  apps: [app({ id: 'echo', name: 'Echo', tools: [echoTool] })],
  logging: { level: LogLevel.Warn },
  // The 1.15 opt-in, retired in 2.0: startup warns once
  future: { builtInHost: true },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  http: {
    port: Number(process.env.PORT),
    routes: [
      { method: 'GET', path: '/values/:id', handler: answerValues },
      { method: 'GET', path: '/express-member', handler: setCookie },
      { method: 'POST', path: '/form', handler: readForm },
      { method: 'GET', path: '/web/:id', fetch: (_request, { params }) => Response.json({ id: params.id }) },
    ],
  },
});
