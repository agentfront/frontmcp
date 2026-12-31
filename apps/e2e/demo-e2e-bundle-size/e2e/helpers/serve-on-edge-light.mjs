// Serves one request with an edge-light bundle, as Vercel's edge runtime does with the project's variables, and prints as JSON the answer with its headers, the warnings, all it logged and the hosts it sent requests to: node serve-on-edge-light.mjs <bundle> <public|local> <remember|codecall|class> <method> [tool]
import { pathToFileURL } from 'node:url';

const [bundle, mode, plugin, method, tool] = process.argv.slice(2);
const warnings = [];
const log = [];
for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
  console[level] = (...args) => {
    log.push(args.join(' '));
    if (level === 'warn') warnings.push(args.join(' '));
  };
}
globalThis.EdgeRuntime = 'edge-runtime';

// An Upstash that has no keys: its REST API answers every command with a result
const requestedHosts = [];
globalThis.fetch = async (input, init) => {
  const { host, pathname } = new URL(input);
  requestedHosts.push(host);
  const result = { result: 0 };
  return Response.json(pathname.endsWith('/pipeline') ? JSON.parse(init.body).map(() => result) : result);
};

const { serve, serveClass } = await import(pathToFileURL(bundle).href);
const handler = await (plugin === 'class' ? serveClass() : serve(mode, plugin));
const response = await handler(
  new Request('https://desk.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: tool ? { name: tool, arguments: {} } : {} }),
  }),
);
const answer = JSON.stringify({
  status: response.status,
  headers: Object.fromEntries(response.headers),
  body: await response.text(),
  warnings,
  log,
  requestedHosts,
});
process.stdout.write(answer, () => process.exit(0));
