// Runs a page bundle's rememberAndRecall() with no file system, behind the Playground's `process` stand-in or with no `process`, and prints the answer and warnings as JSON: node remember-without-file-system.mjs <bundle> <playground|none>
import { pathToFileURL } from 'node:url';

const [bundle, processStandIn] = process.argv.slice(2);
const stdout = process.stdout;
const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));
if (processStandIn === 'none') delete globalThis.process;
else globalThis.process = { env: { NODE_ENV: 'development' }, versions: {}, cwd: () => '/', nextTick: queueMicrotask };

const { rememberAndRecall } = await import(pathToFileURL(bundle).href);
try {
  stdout.write(JSON.stringify({ result: await rememberAndRecall('teal'), warnings }));
} catch (error) {
  stdout.write(JSON.stringify({ error: String(error?.stack ?? error), warnings }));
}
