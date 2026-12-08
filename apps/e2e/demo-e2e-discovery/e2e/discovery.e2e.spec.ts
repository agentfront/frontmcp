/**
 * E2E: file-based registration (#1639). `frontmcp discover` writes src/discovered.generated.ts from the files in
 * src/tools, src/resources and src/prompts; the app passes it to `@App({ discover })` and serves every entry, with a
 * listed tool winning over a discovered one of the same name. The file is static imports, so a bundler follows it.
 */
import * as path from 'path';

import { build } from 'esbuild';

import { expect, test } from '@frontmcp/testing';

import { syncDiscovered } from '../../../../libs/cli/src/commands/discover/discover';

const appRoot = path.resolve(__dirname, '..');

test.describe('File-based registration E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-discovery/src/main.ts',
    project: 'demo-e2e-discovery',
    publicMode: true,
  });

  test('serves the tools, resources and prompts found in the folders', async ({ mcp }) => {
    const tools = await mcp.tools.list();
    expect(tools.map((listed) => listed.name).sort()).toEqual(['add', 'echo', 'multiply']);

    expect((await mcp.tools.call('add', { a: 2, b: 3 })).json()).toEqual({ result: 5 });
    expect((await mcp.tools.call('multiply', { a: 4, b: 5 })).json()).toEqual({ result: 20 });
    expect(await mcp.resources.read('docs://readme')).toHaveTextContent('Every file in src/tools is a tool.');
    expect(await mcp.prompts.get('greet', { name: 'Ada' })).toBeSuccessful();
  });

  test('serves a discovered resource template by its uriTemplate', async ({ mcp }) => {
    const templates = await mcp.resources.listTemplates();

    expect(templates.map((listed) => listed.uriTemplate)).toContain('tickets://{id}');
    expect(await mcp.resources.read('tickets://42')).toHaveTextContent('Ticket 42');
  });

  test('lets a tool listed in the app win over a discovered one with the same name', async ({ mcp }) => {
    expect((await mcp.tools.call('echo', { text: 'hi' })).json()).toEqual({ echoed: 'hi', by: 'listed' });
  });

  test('keeps the committed generated file in sync with the folders', async () => {
    const { changed, files } = await syncDiscovered(appRoot, true, { check: true });

    expect(changed).toBe(false);
    expect(files.tools).toEqual(['src/tools/add.tool.ts', 'src/tools/echo.tool.ts', 'src/tools/math/multiply.tool.ts']);
  });

  test('bundles every discovered file statically', async () => {
    const result = await build({
      entryPoints: [path.join(appRoot, 'src/main.ts')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    });
    const bundle = result.outputFiles[0].text;

    expect(bundle).toContain('Multiply two numbers (a discovered function tool)');
    expect(bundle).toContain('docs://readme');
    expect(bundle).toContain('Greet someone');
  });
});
