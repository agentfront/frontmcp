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
});
