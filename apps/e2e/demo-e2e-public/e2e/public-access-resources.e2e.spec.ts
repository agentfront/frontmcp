/**
 * E2E: `publicAccess.resources` of a public server, over HTTP. An anonymous client reads, subscribes to and lists
 * only the resources and templates `publicAccess` lists, as it calls only the tools it lists. Left out, the list
 * follows `tools`: a server that lists its public tools lists no resource. Anonymous reads count against
 * `publicAccess.rateLimit`.
 */
import { expect, test } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-public/src/main.ts';
const PROJECT = 'demo-e2e-public';

test.describe('publicAccess that lists one resource', () => {
  test.use({
    server: SERVER,
    project: PROJECT,
    env: { PUBLIC_ACCESS_TOOLS: 'whoami', PUBLIC_ACCESS_RESOURCES: 'notes://all' },
  });

  test('reads the listed resource', async ({ mcp }) => {
    const content = await mcp.resources.read('notes://all');

    expect(content).toBeSuccessful();
  });

  test('refuses a template it does not list', async ({ mcp }) => {
    const content = await mcp.resources.read('note://1');

    expect(content.isError).toBe(true);
    expect(content.error?.code).toBe(-32003);
    expect(content.error?.message).toContain('The resource "note://1" is not available to anonymous callers');
  });

  test('lists the listed resource and no template', async ({ mcp }) => {
    const resources = await mcp.resources.list();
    const templates = await mcp.resources.listTemplates();

    expect(resources.map((resource) => resource.uri)).toEqual(['notes://all']);
    expect(templates).toEqual([]);
  });

  test('subscribes to the listed resource and refuses a subscription to the template', async ({ mcp }) => {
    await expect(mcp.resources.subscribe('notes://all')).resolves.toBeUndefined();
    await expect(mcp.resources.subscribe('note://1')).rejects.toThrow('not available to anonymous callers');
  });
});

test.describe('publicAccess that lists tools and leaves resources out', () => {
  test.use({ server: SERVER, project: PROJECT, env: { PUBLIC_ACCESS_TOOLS: 'whoami' } });

  test('lets an anonymous client read and see no resource', async ({ mcp }) => {
    const content = await mcp.resources.read('notes://all');
    const resources = await mcp.resources.list();

    expect(content.isError).toBe(true);
    expect(content.error?.message).toContain('not available to anonymous callers');
    expect(resources).toEqual([]);
  });
});

test.describe('publicAccess.rateLimit and resource reads', () => {
  test.use({ server: SERVER, project: PROJECT, env: { PUBLIC_ACCESS_RATE_LIMIT: '2' } });

  test('counts each anonymous read', async ({ mcp }) => {
    const first = await mcp.resources.read('notes://all');
    const second = await mcp.resources.read('notes://all');
    const third = await mcp.resources.read('notes://all');

    expect(first).toBeSuccessful();
    expect(second).toBeSuccessful();
    expect(third.isError).toBe(true);
    expect(third.error?.message.toLowerCase()).toContain('rate limit');
  });
});
