/** `fetch.egress`: `this.fetch()` of a tool reaches the internal addresses that the server lists, and no other one. */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from '@frontmcp/testing';

const env: Record<string, string> = { EGRESS_ALLOW: '127.0.0.1' };
let address = '';
const internal = http.createServer((request, response) => {
  if (request.url === '/moved') return void response.writeHead(302, { location: 'http://127.0.0.2/' }).end();
  response.end('page of the internal service');
});

beforeAll(async () => {
  await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(internal.address() as AddressInfo).port}`;
});

afterAll(() => {
  internal.closeAllConnections();
  internal.close();
});

test.describe('this.fetch() with fetch.egress', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-egress.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env,
  });

  test('reaches an address in allow', async ({ mcp }) => {
    const result = await mcp.tools.call('read_page', { url: address });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('page of the internal service');
  });

  test('refuses other internal addresses, also behind a redirect', async ({ mcp }) => {
    for (const url of ['http://169.254.169.254/', 'http://localhost/', 'http://10.0.0.1/', `${address}/moved`]) {
      const result = await mcp.tools.call('read_page', { url });
      expect(result).toBeError();
      expect(JSON.stringify(result)).toContain('this.fetch() refused');
    }
  });
});
