import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TestServer } from '../test-server';

describe('TestServer early exit', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-early-exit-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports the whole error output of a server that exits at startup, however long', async () => {
    const script = path.join(dir, 'fail.js');
    fs.writeFileSync(
      script,
      "process.stderr.write('x'.repeat(400000) + '\\n');\nprocess.stderr.write('refused: the last line\\n');\nprocess.exitCode = 1;\n",
    );

    const failure = await TestServer.start({ command: `node ${script}`, startupTimeout: 10_000 }).then(
      () => 'started',
      (error: unknown) => String(error),
    );

    expect(failure).toContain('exited unexpectedly with code 1');
    expect(failure).toContain('refused: the last line');
  }, 30_000);

  it('starts again on another port when localhost may reach another process', async () => {
    const script = path.join(dir, 'taken-once.js');
    const ports = path.join(dir, 'ports');
    fs.writeFileSync(
      script,
      `const fs = require('node:fs');
const port = Number(process.env.PORT);
const first = !fs.existsSync(${JSON.stringify(ports)});
fs.appendFileSync(${JSON.stringify(ports)}, port + '\\n');
if (first) console.warn('[frontmcp] another process listens on ::1:' + port + ', so a browser that opens http://localhost:' + port + ' may reach it instead: this server answers http://127.0.0.1:' + port + ' only.');
require('node:http').createServer((req, res) => res.writeHead(first ? 403 : 200).end()).listen(port, '127.0.0.1');
`,
    );

    const server = await TestServer.start({ command: `node ${script}`, startupTimeout: 20_000 });
    await server.stop();

    // More than two when another program holds the next port
    const tried = fs.readFileSync(ports, 'utf8').trim().split('\n').map(Number);
    expect(tried.length).toBeGreaterThan(1);
    expect(tried.at(-1)).toBe(server.info.port);
  }, 60_000);
});
