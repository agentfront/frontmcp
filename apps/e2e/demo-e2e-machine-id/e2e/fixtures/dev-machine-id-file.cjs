// Prints the machine id a dev-mode process gets from `.frontmcp/machine-id` in its working directory,
// once its background save had time to run. The global Web Crypto is hidden, as on runtimes without
// it, so the machine id comes from the file rather than from the browser-like path.
Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
const { getMachineId } = require('@frontmcp/utils');

const machineId = getMachineId();
setTimeout(() => process.stdout.write(JSON.stringify({ machineId })), 100);
