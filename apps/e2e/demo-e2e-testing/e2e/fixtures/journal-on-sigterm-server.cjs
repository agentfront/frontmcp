// A server that writes "graceful" to JOURNAL when SIGTERM shuts it down.
const fs = require('node:fs');
const http = require('node:http');

const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end('ok');
});

server.listen(Number(process.env.PORT));

process.on('SIGTERM', () => {
  fs.writeFileSync(process.env.JOURNAL, 'graceful');
  server.close(() => process.exit(0));
});
