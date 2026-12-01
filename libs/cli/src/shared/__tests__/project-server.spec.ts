import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { loadProjectServer } from '../project-server';

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('loadProjectServer', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-load-')));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("resolves the SDK from the entry's own package, not from the cwd", async () => {
    const appDir = path.join(workspace, 'apps', 'weather');
    writeFile(path.join(appDir, 'package.json'), '{ "name": "weather" }');
    writeFile(
      path.join(appDir, 'node_modules', '@frontmcp', 'sdk', 'package.json'),
      '{ "name": "@frontmcp/sdk", "main": "index.js" }',
    );
    writeFile(
      path.join(appDir, 'node_modules', '@frontmcp', 'sdk', 'index.js'),
      'module.exports = { from: "weather" };',
    );
    writeFile(
      path.join(appDir, 'node_modules', 'js-yaml', 'package.json'),
      '{ "name": "js-yaml", "main": "index.js" }',
    );
    writeFile(path.join(appDir, 'node_modules', 'js-yaml', 'index.js'), 'module.exports = { yaml: true };');
    const entry = path.join(appDir, 'src', 'main.ts');
    writeFile(entry, "import '@frontmcp/sdk';\nexport default { name: 'weather' };\n");

    const server = await loadProjectServer(entry, workspace);

    expect(server.sdk).toEqual({ from: 'weather' });
    expect(server.serverConfig).toEqual({ name: 'weather' });
    expect(server.requireFromSdk('js-yaml')).toEqual({ yaml: true });
    expect(fs.readdirSync(appDir).filter((name) => name.startsWith('.frontmcp-load-'))).toEqual([]);
    expect(fs.readdirSync(workspace).filter((name) => name.startsWith('.frontmcp-load-'))).toEqual([]);
  });
});
