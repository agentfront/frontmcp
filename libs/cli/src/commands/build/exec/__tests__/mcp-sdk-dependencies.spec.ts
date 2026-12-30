import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import * as path from 'path';

import { mkdir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { bundleWithEsbuild } from '../esbuild-bundler';

/** How `@frontmcp/protocol` loads a dependency of the MCP client, with the line breaks its build leaves. */
const CLIENT_BUNDLE = [
  'module.exports=require("node:module").createRequire(require("node:module").createRequire(',
  '__filename).resolve("@modelcontext\\',
  'protocol/client"))("sse-parser/stream");',
].join('\n');

describe('what a bundle loads at run time', () => {
  let project: string;

  beforeEach(async () => {
    project = await mkdtemp(path.join(tmpdir(), 'mcp-sdk-dependencies-'));
    const files = {
      'main.js': 'console.log(require("@frontmcp/protocol/mcp/client.js").parser);',
      'node_modules/@frontmcp/protocol/mcp/client.js': CLIENT_BUNDLE,
      'node_modules/@modelcontextprotocol/client/index.js': '',
      // Nested, as pnpm installs it: only the MCP client can reach it
      'node_modules/@modelcontextprotocol/client/node_modules/sse-parser/stream.js': 'exports.parser = "bundled";',
    };
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(project, file)), { recursive: true });
      await writeFile(path.join(project, file), content);
    }
  });

  afterEach(() => rm(project, { recursive: true, force: true }));

  it('is nothing for a self-contained bundle, which holds the dependencies of the MCP client too', async () => {
    const outDir = path.join(project, 'out');
    await mkdir(outDir);
    const { bundlePath } = await bundleWithEsbuild(path.join(project, 'main.js'), outDir, { name: 'app' }, {
      selfContained: true,
    });
    await rm(path.join(project, 'node_modules'), { recursive: true });

    expect(execFileSync(process.execPath, [bundlePath]).toString()).toBe('bundled\n');
  });

  it('is listed for any other bundle', async () => {
    const entry = path.join(project, 'main.js');
    await writeFile(entry, 'require("@frontmcp/sdk"); require("fsevents");');
    const { externalImports } = await bundleWithEsbuild(entry, project, { name: 'app' });

    expect(externalImports).toEqual(['@frontmcp/sdk', 'fsevents']);
  });
});
