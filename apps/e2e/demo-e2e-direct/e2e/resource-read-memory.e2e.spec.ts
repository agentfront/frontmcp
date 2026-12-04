/**
 * E2E: a direct client keeps no memory of the resource URIs it read. Reads of 48 distinct URIs of 256 kB each
 * (12 MB in all) leave the heap where it was, as on the MCP SDK v1.
 */
import * as v8 from 'node:v8';
import * as vm from 'node:vm';

import { App, connect, LogLevel, ResourceContext, ResourceTemplate, type DirectClient } from '@frontmcp/sdk';

v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;

/** The heap in use once everything unreachable is gone. */
function heapInUse(): number {
  collectGarbage();
  collectGarbage();
  return process.memoryUsage().heapUsed;
}

const MEGABYTE = 1024 * 1024;

@ResourceTemplate({ name: 'page', uriTemplate: 'pages://{id}' })
class PageResource extends ResourceContext<{ id: string }> {
  async execute() {
    return 'page';
  }
}

@App({ id: 'pages', name: 'Pages', resources: [PageResource] })
class PagesApp {}

describe('Resource reads through a direct client E2E', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'direct-read-memory', version: '1.0.0' },
      apps: [PagesApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it('keeps no memory in proportion to the distinct URIs it read', async () => {
    await client.readResource('pages://warm-up');
    const before = heapInUse();

    for (let read = 0; read < 48; read++) {
      const result = await client.readResource(`pages://${read}${'-'.repeat(256 * 1024)}`);
      expect(result.contents).toHaveLength(1);
    }

    expect(heapInUse() - before).toBeLessThan(4 * MEGABYTE);
  });
});
