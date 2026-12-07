import { promises as fsp, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

import { frontmcpConfigSchema } from '../../../config/frontmcp-config.schema';
import { discoverSettings, findDiscoveredFiles, renderDiscovered, syncDiscovered } from '../discover';

describe('frontmcp discover (#1639)', () => {
  let root: string;

  async function write(file: string, text = 'export default {};\n') {
    const full = path.join(root, file);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, text);
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'frontmcp-discover-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds the entry files of each folder in path order, without tests, declarations, indexes or private files', async () => {
    await write('src/tools/subtract.tool.ts');
    await write('src/tools/add.tool.ts');
    await write('src/tools/math/multiply.tool.ts');
    await write('src/tools/add.tool.spec.ts');
    await write('src/tools/types.d.ts');
    await write('src/tools/index.ts');
    await write('src/tools/_shared.ts');
    await write('src/tools/__tests__/helper.ts');
    await write('src/prompts/greet.prompt.ts');

    const files = await findDiscoveredFiles(root, discoverSettings(true));

    expect(files).toEqual({
      tools: ['src/tools/add.tool.ts', 'src/tools/math/multiply.tool.ts', 'src/tools/subtract.tool.ts'],
      resources: [],
      prompts: ['src/prompts/greet.prompt.ts'],
    });
  });

  it('renders static imports relative to the generated file', () => {
    const text = renderDiscovered(root, path.join(root, 'src/discovered.generated.ts'), {
      tools: ['src/tools/add.tool.ts'],
      resources: [],
      prompts: ['src/prompts/greet.prompt.ts'],
    });

    expect(text).toContain("import tool0 from './tools/add.tool';");
    expect(text).toContain("import prompt0 from './prompts/greet.prompt';");
    expect(text).toContain("    { file: 'src/tools/add.tool.ts', entry: tool0 },");
    expect(text).toContain('  resources: [],');
    expect(text).toContain("import type { DiscoveredEntries } from '@frontmcp/sdk';");
  });

  it('writes the file only when it changed, and --check reports an out-of-date file without writing', async () => {
    await write('src/tools/add.tool.ts');
    const first = await syncDiscovered(root, true);
    const again = await syncDiscovered(root, true);
    await write('src/tools/subtract.tool.ts');
    const checked = await syncDiscovered(root, true, { check: true });

    expect(first.changed).toBe(true);
    expect(again.changed).toBe(false);
    expect(checked.changed).toBe(true);
    expect(await fsp.readFile(first.outFile, 'utf8')).not.toContain('subtract');
  });

  it('honours custom folders and output, and generates the same text on every run', async () => {
    await write('lib/actions/b.ts');
    await write('lib/actions/a.ts');
    const config = { tools: 'lib/actions', out: 'lib/registry/entries.ts' };

    const { outFile } = await syncDiscovered(root, config);
    const text = await fsp.readFile(outFile, 'utf8');

    expect(outFile).toBe(path.join(root, 'lib/registry/entries.ts'));
    expect(text.indexOf("from '../actions/a'")).toBeLessThan(text.indexOf("from '../actions/b'"));
    expect(renderDiscovered(root, outFile, await findDiscoveredFiles(root, discoverSettings(config)))).toBe(text);
  });

  it('accepts discover in frontmcp.config: true or folders, and refuses unknown keys', () => {
    const base = { name: 'demo', deployments: [{ target: 'node' }] };
    expect(frontmcpConfigSchema.parse({ ...base, discover: true }).discover).toBe(true);
    expect(frontmcpConfigSchema.parse({ ...base, discover: { tools: 'app/tools' } }).discover).toEqual({
      tools: 'app/tools',
    });
    expect(() => frontmcpConfigSchema.parse({ ...base, discover: { folders: [] } })).toThrow();
  });
});
