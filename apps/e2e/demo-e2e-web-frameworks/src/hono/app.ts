import { Hono } from 'hono';

import { handleMcpRequest } from '../mcp-server';

export const app = new Hono();

app.all('/mcp/*', (c) => handleMcpRequest(c.req.raw));
app.all('/.well-known/oauth-protected-resource/mcp', (c) => handleMcpRequest(c.req.raw));
