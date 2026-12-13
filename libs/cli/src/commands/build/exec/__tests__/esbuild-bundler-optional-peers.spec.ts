import { execFileSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';

import { ensureDir, mkdtemp, readFile, rm, writeFile } from '@frontmcp/utils';

import { OPTIONAL_RUNTIME_PEERS } from '../../../package/runtime-packages';

const BUNDLER = path.resolve(__dirname, '../esbuild-bundler.ts');

describe('bundleWithEsbuild, self-contained, in a project without the optional peers', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-sea-peers-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps each optional peer the SDK loads a runtime require, as mcpb and the single binary need', async () => {
    // A stand-in SDK that requires every optional peer outside a try/catch, as its http chunk requires @frontmcp/host-express
    const sdk = path.join(dir, 'node_modules', '@frontmcp', 'sdk');
    await ensureDir(sdk);
    await writeFile(path.join(sdk, 'package.json'), '{"name":"@frontmcp/sdk","version":"0.0.0","main":"index.js"}');
    const requires = OPTIONAL_RUNTIME_PEERS.map((name) => `require(${JSON.stringify(name)})`);
    await writeFile(path.join(sdk, 'index.js'), `exports.peers = () => [${requires.join(', ')}];\n`);
    const entry = path.join(dir, 'main.js');
    await writeFile(entry, "module.exports = require('@frontmcp/sdk');\n");
    const script = path.join(dir, 'bundle.cjs');
    await writeFile(
      script,
      `require(${JSON.stringify(BUNDLER)})
  .bundleWithEsbuild(${JSON.stringify(entry)}, ${JSON.stringify(path.join(dir, 'out'))}, { name: 'app' }, { selfContained: true })
  .then((result) => process.stdout.write(result.bundlePath));\n`,
    );

    // A process of its own: Jest's resolver finds the workspace's @frontmcp/* packages, which a fresh project lacks
    const bundlePath = execFileSync(process.execPath, [require.resolve('tsx/cli'), script], {
      cwd: dir,
      encoding: 'utf8',
    });

    const bundle = await readFile(bundlePath);
    expect(bundle).toContain('// node_modules/@frontmcp/sdk/index.js');
    for (const name of OPTIONAL_RUNTIME_PEERS) expect(bundle).toContain(`require("${name}")`);
  }, 60000);

  it('bundles the copy a dependency has nested under itself, as a pnpm install leaves it', async () => {
    const toolDep = path.join(dir, 'node_modules', 'tool-dep');
    const nestedOpenai = path.join(toolDep, 'node_modules', 'openai');
    await ensureDir(nestedOpenai);
    await writeFile(path.join(toolDep, 'package.json'), '{"name":"tool-dep","version":"1.0.0","main":"index.js"}');
    await writeFile(path.join(toolDep, 'index.js'), "exports.client = require('openai').marker;\n");
    await writeFile(path.join(nestedOpenai, 'package.json'), '{"name":"openai","version":"6.0.0","main":"index.js"}');
    await writeFile(path.join(nestedOpenai, 'index.js'), "exports.marker = 'nested-openai-copy';\n");
    const entry = path.join(dir, 'main.js');
    await writeFile(entry, "module.exports = require('tool-dep');\n");
    const script = path.join(dir, 'bundle.cjs');
    await writeFile(
      script,
      `require(${JSON.stringify(BUNDLER)})
  .bundleWithEsbuild(${JSON.stringify(entry)}, ${JSON.stringify(path.join(dir, 'out'))}, { name: 'app' }, { selfContained: true })
  .then((result) => process.stdout.write(result.bundlePath));\n`,
    );

    const bundlePath = execFileSync(process.execPath, [require.resolve('tsx/cli'), script], {
      cwd: dir,
      encoding: 'utf8',
    });

    const bundle = await readFile(bundlePath);
    expect(bundle).toContain('// node_modules/tool-dep/node_modules/openai/index.js');
    expect(bundle).toContain('nested-openai-copy');
    expect(bundle).not.toContain('require("openai")');
  }, 60000);

  it("bundles the file the project's tsconfig paths map an optional peer to", async () => {
    // A folder of its own: tsx, which runs the bundler from `dir`, would otherwise apply these paths itself
    const app = path.join(dir, 'app');
    await ensureDir(path.join(app, 'shims'));
    await writeFile(path.join(app, 'shims', 'openai.ts'), "export const marker = 'openai-path-shim';\n");
    await writeFile(
      path.join(app, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { openai: ['./shims/openai.ts'] } } }),
    );
    const entry = path.join(app, 'main.ts');
    await writeFile(entry, "import { marker } from 'openai';\nexport const shim = marker;\n");
    const script = path.join(dir, 'bundle.cjs');
    await writeFile(
      script,
      `require(${JSON.stringify(BUNDLER)})
  .bundleWithEsbuild(${JSON.stringify(entry)}, ${JSON.stringify(path.join(dir, 'out'))}, { name: 'app' }, { selfContained: true })
  .then((result) => process.stdout.write(result.bundlePath));\n`,
    );

    const bundlePath = execFileSync(process.execPath, [require.resolve('tsx/cli'), script], {
      cwd: dir,
      encoding: 'utf8',
    });

    const bundle = await readFile(bundlePath);
    expect(bundle).toContain('openai-path-shim');
    expect(bundle).not.toContain('require("openai")');
  }, 60000);
});
