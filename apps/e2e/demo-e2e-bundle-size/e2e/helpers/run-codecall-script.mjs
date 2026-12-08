// Runs one CodeCall script from a page bundle and prints the answer, or why it failed, as JSON: node run-codecall-script.mjs <bundle> <script> <optionsJson>
import { pathToFileURL } from 'node:url';

const [bundle, script, options] = process.argv.slice(2);
const { runScript } = await import(pathToFileURL(bundle).href);
try {
  process.stdout.write(JSON.stringify({ result: await runScript(script, JSON.parse(options)) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: { name: error.name, code: error.code, message: error.message } }));
}
