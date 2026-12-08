import { promises as fsp, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

import { frontmcpConfigSchema } from '../../../config/frontmcp-config.schema';
import { discoverSettings, findDiscoveredFiles, renderDiscovered, syncDiscovered, watchDiscovered } from '../discover';
import { startDiscovery } from '../run-discover';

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

  it('leaves the generated file out when it sits in a discovered folder', async () => {
    await write('src/tools/add.tool.ts');
    const config = { out: 'src/tools/generated.ts' };

    await syncDiscovered(root, config);
    const again = await syncDiscovered(root, config);

    expect(again.changed).toBe(false);
    expect(again.files.tools).toEqual(['src/tools/add.tool.ts']);
    expect(await fsp.readFile(again.outFile, 'utf8')).not.toContain("from './generated'");
  });

  describe('watchDiscovered', () => {
    const stops: Array<() => void> = [];
    afterEach(() => {
      for (const stop of stops.splice(0)) stop();
      jest.restoreAllMocks();
    });

    async function eventually(check: () => Promise<boolean>, timeoutMs = 5000) {
      const until = Date.now() + timeoutMs;
      while (!(await check())) {
        if (Date.now() > until) throw new Error('condition not met in time');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    const watcherReady = () => new Promise((resolve) => setTimeout(resolve, 300));
    const generated = () => fsp.readFile(path.join(root, 'src/discovered.generated.ts'), 'utf8').catch(() => '');

    it('picks up a folder created after the watch started', async () => {
      await write('src/tools/add.tool.ts');
      await syncDiscovered(root, true);
      const onError = jest.fn();
      stops.push(watchDiscovered(root, true, onError));
      await watcherReady();

      await write('src/resources/readme.resource.ts');

      await eventually(async () => (await generated()).includes("from './resources/readme.resource'"));
      expect(onError).not.toHaveBeenCalled();
    });

    it('waits for a missing parent folder too, then for the folder inside it', async () => {
      const config = { tools: 'lib/app/tools', out: 'lib/generated.ts' };
      await fsp.mkdir(path.join(root, 'lib'), { recursive: true });
      stops.push(watchDiscovered(root, config, jest.fn()));
      await watcherReady();

      await fsp.mkdir(path.join(root, 'lib/app'));
      await watcherReady();
      await write('lib/app/tools/add.tool.ts');

      await eventually(async () =>
        (await fsp.readFile(path.join(root, 'lib/generated.ts'), 'utf8').catch(() => '')).includes(
          './app/tools/add.tool',
        ),
      );
    });

    it('keeps the file current while frontmcp test --watch runs, and stops with it', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      await write('src/tools/add.tool.ts');
      const stop = await startDiscovery(root, { discover: true }, { watch: true });
      stops.push(stop);
      await watcherReady();

      await write('src/tools/subtract.tool.ts');
      await eventually(async () => (await generated()).includes("from './tools/subtract.tool'"));

      stop();
      await write('src/tools/divide.tool.ts');
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await generated()).not.toContain('divide');
    });

    it('only syncs once for a run without --watch', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      await write('src/tools/add.tool.ts');
      stops.push(await startDiscovery(root, { discover: true }, { watch: false }));

      await write('src/tools/subtract.tool.ts');
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(await generated()).toContain("from './tools/add.tool'");
      expect(await generated()).not.toContain('subtract');
    });

    it('runs one regeneration at a time, so a slow earlier run cannot overwrite a later one', async () => {
      await write('src/tools/add.tool.ts');
      let inFlight = 0;
      let mostInFlight = 0;
      const realWrite = fsp.writeFile.bind(fsp);
      jest.spyOn(fsp, 'writeFile').mockImplementation(async (...args: Parameters<typeof fsp.writeFile>) => {
        inFlight++;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 400));
        try {
          return await realWrite(...args);
        } finally {
          inFlight--;
        }
      });
      stops.push(watchDiscovered(root, true, jest.fn()));
      await watcherReady();

      await realWrite(path.join(root, 'src/tools/b.tool.ts'), 'export default {};\n');
      await new Promise((resolve) => setTimeout(resolve, 250));
      await realWrite(path.join(root, 'src/tools/c.tool.ts'), 'export default {};\n');

      await eventually(async () => (await generated()).includes("from './tools/c.tool'"));
      expect(mostInFlight).toBe(1);
      expect(await generated()).toContain("from './tools/b.tool'");
    });
  });

  it('accepts discover in frontmcp.config: true or folders, and refuses unknown keys', () => {
    const base = { name: 'demo', deployments: [{ target: 'node' }] };
    expect(frontmcpConfigSchema.parse({ ...base, discover: true }).discover).toBe(true);
    expect(frontmcpConfigSchema.parse({ ...base, discover: { tools: 'app/tools' } }).discover).toEqual({
      tools: 'app/tools',
    });
    expect(() => frontmcpConfigSchema.parse({ ...base, discover: { folders: [] } })).toThrow();
  });

  it('matches the generated file the Nx app generator writes for its sample tool (#1845)', async () => {
    const template = path.resolve(
      __dirname,
      '../../../../../nx-plugin/src/generators/app/discover/files/src/discovered.generated.ts__tmpl__',
    );
    const files = { tools: ['src/tools/hello.tool.ts'], resources: [], prompts: [] };

    expect(renderDiscovered(root, path.join(root, 'src/discovered.generated.ts'), files)).toBe(
      await fsp.readFile(template, 'utf8'),
    );
  });
});
