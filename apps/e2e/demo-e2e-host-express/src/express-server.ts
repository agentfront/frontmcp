import express from 'express';

import { z } from '@frontmcp/lazy-zod';
import { app, LogLevel, tool, type FrontMcpConfigInput, type ServerRequestHandler } from '@frontmcp/sdk';

const echoTool = tool({ name: 'echo', inputSchema: { text: z.string() } })((input) => ({ echoed: input.text }));

const expressRouter = express.Router();
expressRouter.use((_req, res, next) => {
  res.set('x-express-middleware', 'ran');
  next();
});
expressRouter.get('/express/visit', (req, res) => {
  res.cookie('visited', 'yes').json({ ip: req.ip, query: req.query });
});

/** A server with one tool, and an Express router as an `http.routes` handler. */
export const expressServerConfig = {
  info: { name: 'Demo E2E Host Express', version: '0.1.0' },
  apps: [app({ id: 'echo', name: 'Echo', tools: [echoTool] })],
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  http: {
    routes: [{ method: 'GET', path: '/express/visit', handler: expressRouter as unknown as ServerRequestHandler }],
  },
} satisfies FrontMcpConfigInput;
