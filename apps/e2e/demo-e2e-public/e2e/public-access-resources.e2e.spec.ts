/** E2E: `publicAccess.resources` holds an anonymous caller to the resources it lists; left out, every one is served. */
import { expect, test } from '@frontmcp/testing';

const SERVER = { server: 'apps/e2e/demo-e2e-public/src/main.ts', project: 'demo-e2e-public' } as const;
const env = { JWT_SECRET: 'public-e2e-shared-secret-0123456789abc', PUBLIC_ACCESS_TOOLS: 'whoami' };
const NOTES = 'notes://all';

test.describe('publicAccess without resources', () => {
  test.use({ ...SERVER, env });

  test('serves every resource, and startup names the option', async ({ mcp, server }) => {
    expect((await mcp.resources.read(NOTES)).isSuccess).toBe(true);
    expect(server.getLogs().filter((line) => line.includes('Set publicAccess.resources'))).toHaveLength(1);
  });
});

test.describe('publicAccess with resources', () => {
  test.use({ ...SERVER, env: { ...env, PUBLIC_ACCESS_RESOURCES: 'docs://readme' } });

  test('refuses and hides a resource it does not list', async ({ mcp }) => {
    const answer = await mcp.resources.read(NOTES);

    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.error)).toContain('not available to anonymous callers');
    expect((await mcp.resources.list()).map(({ uri }) => uri)).not.toContain(NOTES);
  });
});
