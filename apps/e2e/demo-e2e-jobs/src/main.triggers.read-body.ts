/**
 * The job triggers server behind a Node server of its own that reads the body of each webhook request before FrontMCP
 * does, as an app with a body parser of its own in front would: FrontMCP gets the request without its body's bytes.
 */
import * as http from 'node:http';

import { getServerlessHandlerAsync } from '@frontmcp/sdk';

const DEFAULT_PORT = 3125;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;

async function main(): Promise<void> {
  // The decorated server makes a handler instead of listening, and this server listens in its place
  process.env['FRONTMCP_SERVERLESS'] = '1';
  await import('./main.triggers.js');
  const handler = (await getServerlessHandlerAsync()) as http.RequestListener;
  http
    .createServer((req, res) => {
      if (!req.url?.startsWith('/hooks/')) return handler(req, res);
      req.on('end', () => handler(req, res));
      req.resume();
    })
    .listen(port);
}

void main();
