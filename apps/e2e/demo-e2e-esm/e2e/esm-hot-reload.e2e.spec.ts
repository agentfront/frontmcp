/**
 * E2E Tests for ESM Hot-Reload (Version Polling)
 *
 * Tests the auto-update pipeline:
 * 1. Start with @test/esm-tools v1.0.0 (2 tools: echo, add)
 * 2. Publish v1.1.0 with 3 tools (echo, add, multiply) via /_admin/publish
 * 3. Wait for the VersionPoller to detect the new version
 * 4. Verify the new tool appears in tools/list
 * 5. Call the new tool to confirm it works
 *
 * And for `@test/esm-full`, whose version 1.1.0 has its own provider, skill, agent, job and workflow: each kind
 * of entry is replaced by the new version's.
 *
 * Set DEBUG_E2E=1 for verbose logging.
 */
import * as path from 'node:path';

import { buildSync } from 'esbuild';

import { expect, test, TestServer } from '@frontmcp/testing';

const DEBUG = process.env['DEBUG_E2E'] === '1';
const log = DEBUG ? console.log.bind(console) : () => {};

// ESM package server instance
let esmServer: TestServer | null = null;

// Port configuration
const ESM_SERVER_PORT = 50411;

const UPDATED_BUNDLE = `
module.exports = {
  default: {
    name: '@test/esm-tools',
    version: '1.1.0',
    tools: [
      {
        name: 'echo',
        description: 'Echoes the input message back',
        inputSchema: {
          type: 'object',
          properties: { message: { type: 'string' } },
          required: ['message'],
        },
        execute: async (input) => ({
          content: [{ type: 'text', text: JSON.stringify(input) }],
        }),
      },
      {
        name: 'add',
        description: 'Adds two numbers',
        inputSchema: {
          type: 'object',
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
          },
          required: ['a', 'b'],
        },
        execute: async (input) => ({
          content: [{ type: 'text', text: String(Number(input.a) + Number(input.b)) }],
        }),
      },
      {
        name: 'multiply',
        description: 'Multiplies two numbers',
        inputSchema: {
          type: 'object',
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
          },
          required: ['a', 'b'],
        },
        execute: async (input) => ({
          content: [{ type: 'text', text: String(Number(input.a) * Number(input.b)) }],
        }),
      },
    ],
  },
};
`;

/** `@test/esm-full` at `version`, built as the package server builds its fixtures. */
function fullPackageBundle(version: string): string {
  const result = buildSync({
    entryPoints: [path.join(__dirname, '../src/esm-package-server/fixtures/full-package.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'es2022',
    write: false,
    external: ['@frontmcp/sdk', 'zod', 'reflect-metadata'],
    define: { PACKAGE_VERSION: JSON.stringify(version) },
  });
  return result.outputFiles[0].text.replace(/\/\/ Annotate the CommonJS export names for ESM import in node:\n/g, '');
}

async function publish(packageName: string, version: string, bundle: string): Promise<void> {
  const publishRes = await fetch(`http://127.0.0.1:${esmServer!.info.port}/_admin/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ package: packageName, version, bundle }),
  });
  expect(publishRes.ok).toBe(true);
}

// Start local ESM package server before all tests
beforeAll(async () => {
  log(`[E2E] Starting ESM package server on port ${ESM_SERVER_PORT}...`);
  try {
    esmServer = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-esm/src/esm-package-server/main.ts',
      project: 'esm-package-server-hot-reload',
      port: ESM_SERVER_PORT,
      startupTimeout: 30000,
      healthCheckPath: '/@test/esm-tools',
      debug: DEBUG,
      env: { ESM_SERVER_PORT: String(ESM_SERVER_PORT) },
    });
    log('[E2E] ESM package server started:', esmServer.info.baseUrl);
    // Propagate actual port for the test fixture's MCP demo server
    process.env['ESM_SERVER_PORT'] = String(esmServer.info.port);
  } catch (error) {
    console.error('[E2E] Failed to start ESM package server:', error);
    throw error;
  }
}, 60000);

// Stop ESM package server after all tests
afterAll(async () => {
  delete process.env['ESM_SERVER_PORT'];
  if (esmServer) {
    log('[E2E] Stopping ESM package server...');
    await esmServer.stop();
    esmServer = null;
  }
}, 30000);

test.describe('ESM Hot-Reload E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-esm/src/main-hot-reload.ts',
    project: 'demo-e2e-esm-hot-reload',
    publicMode: true,
    logLevel: DEBUG ? 'debug' : 'warn',
    startupTimeout: 60000,
  });

  test('detects new version and registers new tools', async ({ mcp }) => {
    // Step 1: Wait for ESM tools to load (async loading after server start)
    let initialTools: Array<{ name: string }> = [];
    let initialNames: string[] = [];
    for (let i = 0; i < 15; i++) {
      initialTools = await mcp.tools.list();
      initialNames = initialTools.map((t: { name: string }) => t.name);
      log('[TEST] Poll initial tools:', initialNames);
      if (initialNames.includes('esm.echo') && initialNames.includes('esm.add')) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    expect(initialTools).toContainTool('esm.echo');
    expect(initialTools).toContainTool('esm.add');
    expect(initialNames).not.toContain('esm.multiply');

    // Step 2: Publish v1.1.0 with 3 tools (adds multiply)
    const publishUrl = `http://127.0.0.1:${esmServer!.info.port}/_admin/publish`;
    const publishRes = await fetch(publishUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        package: '@test/esm-tools',
        version: '1.1.0',
        bundle: UPDATED_BUNDLE,
      }),
    });
    expect(publishRes.ok).toBe(true);
    log('[TEST] Published v1.1.0');

    // Step 3: Poll tools/list until esm.multiply appears (max ~30s)
    let multiplyFound = false;
    for (let i = 0; i < 15; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const tools = await mcp.tools.list();
      const names = tools.map((t: { name: string }) => t.name);
      log(`[TEST] Poll ${i + 1}: tools =`, names);
      if (names.includes('esm.multiply')) {
        multiplyFound = true;
        break;
      }
    }

    expect(multiplyFound).toBe(true);

    // Step 4: Call the new tool
    const result = await mcp.tools.call('esm.multiply', { a: 3, b: 4 });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('12');
  });

  test('replaces every kind of entry of a package with the new version', async ({ mcp, server }) => {
    const guestBookPage = () => fetch(`${server.info.baseUrl}/widgets/full.full.guest-book`);
    const greeting = async () => (await mcp.tools.call('full.greet', { name: 'Ada' })).text() ?? '';
    for (let i = 0; i < 15 && !(await greeting()).includes('from 1.0.0'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    expect(await greeting()).toContain('Hello, Ada, from 1.0.0');
    expect(await mcp.resources.list()).toContainResource('skill://welcome/SKILL.md');
    expect(await (await guestBookPage()).text()).toContain('<p>The guest book</p>');

    await publish('@test/esm-full', '1.1.0', fullPackageBundle('1.1.0'));

    let updated = false;
    for (let i = 0; i < 15 && !updated; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      updated = (await greeting()).includes('from 1.1.0');
    }
    expect(updated).toBe(true);

    const resources = await mcp.resources.list();
    expect(resources).toContainResource('skill://farewell/SKILL.md');
    expect(resources.map((resource: { uri: string }) => resource.uri)).not.toContain('skill://welcome/SKILL.md');
    const agent = await mcp.tools.call('invoke_concierge', { name: 'Grace' });
    expect(agent).toHaveTextContent('Hello, Grace, from 1.1.0');
    const job = await mcp.tools.call('execute_job', { name: 'welcome-batch', input: { names: ['Ada'] } });
    expect(job).toHaveTextContent('1.1.0');
    const workflow = await mcp.tools.call('execute_workflow', { name: 'welcome-flow' });
    expect(workflow).toHaveTextContent('completed');
    // The tool of the page is gone; the one of its name that jobs call has no page of its own
    expect((await guestBookPage()).status).toBe(404);
  });
});
