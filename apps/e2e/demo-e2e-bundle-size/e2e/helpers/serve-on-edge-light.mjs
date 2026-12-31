// Serves one request with an edge-light bundle, as Vercel's edge runtime does with the project's variables, and prints the answer and the warnings as JSON: node serve-on-edge-light.mjs <bundle> <tool>
import { pathToFileURL } from 'node:url';

const [bundle, tool] = process.argv.slice(2);
const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));
globalThis.EdgeRuntime = 'edge-runtime';

const { serve } = await import(pathToFileURL(bundle).href);
const handler = await serve();
const response = await handler(
  new Request('https://desk.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: {} } }),
  }),
);
const answer = JSON.stringify({ status: response.status, body: await response.text(), warnings });
process.stdout.write(answer, () => process.exit(0));
