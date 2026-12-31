/**
 * E2E: `frontmcp build --target mcpb` of a project with `"type": "module"` whose sources import its `package.json`,
 * which `tsc` copies next to the CommonJS files it writes.
 */
import { spawnSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';

import { ensureDir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { extractArchive } from './helpers/archive';
import { runFrontmcp } from './helpers/mcpb-build';

// The scratch project lives inside this app so `node_modules` resolves upward to the repo root.
const SCRATCH_ROOT = path.resolve(__dirname, '..');
const APP = 'es-module-demo';

const PROJECT = {
  'package.json': JSON.stringify({ name: APP, version: '4.5.6', description: 'Orders of a shop', type: 'module' }),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      types: ['node'],
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
    include: ['src/**/*.ts'],
  }),
  'src/main.ts': `import 'reflect-metadata';
import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

import { description, version } from '../package.json';

@Tool({ name: 'describe_shop', description, inputSchema: {} })
class DescribeShopTool extends ToolContext {
  async execute() {
    return description;
  }
}

@App({ name: 'shop', tools: [DescribeShopTool] })
class ShopApp {}

@FrontMcp({
  info: { name: 'Shop', version },
  apps: [ShopApp],
  auth: { mode: 'public' },
  logging: { level: LogLevel.Warn, enableConsole: false },
})
export default class Server {}
`,
};

describe('frontmcp build --target mcpb of a project with "type": "module"', () => {
  let projectDir: string;
  let extractDir: string;

  beforeAll(async () => {
    projectDir = await mkdtemp(path.join(SCRATCH_ROOT, '.scratch-mcpb-es-module-'));
    extractDir = await mkdtemp(path.join(os.tmpdir(), 'mcpb-es-module-'));
    await ensureDir(path.join(projectDir, 'src'));
    for (const [file, content] of Object.entries(PROJECT)) await writeFile(path.join(projectDir, file), content);
  });

  afterAll(async () => {
    await rm(projectDir, { recursive: true, force: true });
    await rm(extractDir, { recursive: true, force: true });
  });

  it('ships a server that starts, with the fields the sources read from package.json', async () => {
    const { exitCode, stderr } = runFrontmcp(['build', '--target', 'mcpb'], projectDir);
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });

    await extractArchive(path.join(projectDir, 'dist', 'mcpb', `${APP}-4.5.6.mcpb`), extractDir);
    const messages = [
      {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'host', version: '1.0.0' } },
      },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} },
    ];
    const { stdout } = spawnSync(process.execPath, [path.join(extractDir, 'server', 'index.js')], {
      env: { ...process.env, FRONTMCP_STDIO: '1', HOME: extractDir, NODE_PATH: '' },
      input: messages.map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''),
      encoding: 'utf-8',
      timeout: 30_000,
    });

    expect(stdout).toContain('"version":"4.5.6"');
    expect(stdout).toContain('"description":"Orders of a shop"');
  }, 240_000);
});
