// A server with future.builtInHost and no @frontmcp/host-express serves on the built-in node:http host.
import * as path from 'node:path';

import { expect, test } from '@frontmcp/testing';

const fixture = (file: string) => path.join('apps/e2e/demo-e2e-builtin-host/fixture', file);

test.describe('a server with future.builtInHost', () => {
  test.use({
    server: `node --require ./${fixture('without-host-express.cjs')} ${fixture('server.cjs')}`,
    project: 'demo-e2e-builtin-host',
    publicMode: true,
  });

  test('serves MCP', async ({ mcp }) => {
    const result = await mcp.tools.call('echo', { text: 'built-in' });

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ echoed: 'built-in' });
  });

  test('serves its own routes with a flat query, and no Express member', async ({ server }) => {
    const values = await fetch(`${server.info.baseUrl}/values/42?filter[a]=1`);
    const expressMember = await fetch(`${server.info.baseUrl}/express-member`);

    expect(await values.json()).toEqual({ params: { id: '42' }, query: { 'filter[a]': '1' } });
    expect(expressMember.status).toBe(500);
  });
});
