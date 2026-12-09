// A CommonJS project whose server starts in the working directory it is run in, and reports its machine id.
require('reflect-metadata');
const { create, LogLevel } = require('@frontmcp/sdk');
const { getMachineId } = require('@frontmcp/utils');

(async () => {
  const server = await create({
    info: { name: 'machine-id-file', version: '1.0.0' },
    logging: { level: LogLevel.Off },
  });
  const machineId = getMachineId();
  // The machine id file is written in the background: give it a moment before the process ends
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.stdout.write(JSON.stringify({ machineId }));
  await server.dispose();
})();
