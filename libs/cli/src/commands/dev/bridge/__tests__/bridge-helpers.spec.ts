import { promises as fsp, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

import { bridgeDiscovery, mcpPathOf } from '../index';
import { createDevWatcher } from '../watcher';

describe('mcpPathOf', () => {
  it.each([
    [undefined, '/'],
    ['', '/'],
    ['/', '/'],
    ['mcp', '/mcp'],
    ['/mcp/', '/mcp'],
    ['/api/mcp', '/api/mcp'],
  ])('%p → %p', (input, expected) => {
    expect(mcpPathOf(input)).toBe(expected);
  });
});

describe('bridge discovery', () => {
  let root: string;
  const generated = () => fsp.readFile(path.join(root, 'src/discovered.generated.ts'), 'utf8');

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'frontmcp-bridge-discover-'));
    await fsp.mkdir(path.join(root, 'src/tools'), { recursive: true });
    await fsp.writeFile(path.join(root, 'src/tools/add.tool.ts'), 'export default {};\n');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the generated file before the first child starts, with its notice on stderr, never stdout', async () => {
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const discovery = await bridgeDiscovery(root, { discover: true });

    expect(await generated()).toContain("from './tools/add.tool'");
    expect(discovery.outFile).toBe(path.join(root, 'src/discovered.generated.ts'));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[discover]'));
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('regenerates on sync, so a tool added before a restart is served by the restarted child', async () => {
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const discovery = await bridgeDiscovery(root, { discover: true });
    await fsp.writeFile(path.join(root, 'src/tools/subtract.tool.ts'), 'export default {};\n');
    const notices: string[] = [];

    await discovery.sync((message) => notices.push(message));

    expect(await generated()).toContain("from './tools/subtract.tool'");
    expect(notices).toEqual([expect.stringContaining('2 entries')]);
  });

  it('runs one sync at a time, so a slower earlier listing never overwrites a newer one', async () => {
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const discovery = await bridgeDiscovery(root, { discover: true });
    const readdir = fsp.readdir.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    jest.spyOn(fsp, 'readdir').mockImplementation((async (...args: unknown[]) => {
      const listed = await readdir(...args);
      if (++calls === 1) await firstHeld;
      return listed;
    }) as never);
    await fsp.writeFile(path.join(root, 'src/tools/subtract.tool.ts'), 'export default {};\n');
    const first = discovery.sync(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fsp.writeFile(path.join(root, 'src/tools/multiply.tool.ts'), 'export default {};\n');
    const second = discovery.sync(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseFirst();

    await Promise.all([first, second]);

    expect(await generated()).toContain("from './tools/multiply.tool'");
  });

  it('keeps syncing after a failed run', async () => {
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const discovery = await bridgeDiscovery(root, { discover: true });
    jest.spyOn(fsp, 'readdir').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await fsp.writeFile(path.join(root, 'src/tools/subtract.tool.ts'), 'export default {};\n');

    await expect(discovery.sync(() => undefined)).rejects.toThrow('EACCES');
    await discovery.sync(() => undefined);

    expect(await generated()).toContain("from './tools/subtract.tool'");
  });

  it('does nothing without discover in the config', async () => {
    const discovery = await bridgeDiscovery(root, {});

    await discovery.sync(() => undefined);

    expect(discovery.outFile).toBeUndefined();
    await expect(generated()).rejects.toThrow();
  });
});

describe('createDevWatcher ignorePaths', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'frontmcp-bridge-watch-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('does not restart for a file the bridge writes itself, and still does for others', async () => {
    const changes: string[] = [];
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), reloadEvent: jest.fn() } as never;
    const watcher = createDevWatcher({
      rootDir: root,
      debounceMs: 20,
      log,
      ignorePaths: [path.join(root, 'generated.ts')],
      onChange: (trigger) => changes.push(trigger),
    });
    watcher.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await fsp.writeFile(path.join(root, 'generated.ts'), 'export {};\n');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await fsp.writeFile(path.join(root, 'main.ts'), 'export {};\n');
      const until = Date.now() + 3000;
      while (!changes.includes('main.ts') && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(changes).toContain('main.ts');
      expect(changes).not.toContain('generated.ts');
    } finally {
      watcher.stop();
    }
  });

  it('restarts for an added .mts or .cts source file', async () => {
    const changes: string[] = [];
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), reloadEvent: jest.fn() } as never;
    const watcher = createDevWatcher({
      rootDir: root,
      debounceMs: 20,
      log,
      onChange: (trigger) => changes.push(trigger),
    });
    watcher.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (const file of ['add.tool.mts', 'sub.tool.cts']) {
        await fsp.writeFile(path.join(root, file), 'export {};\n');
        const until = Date.now() + 3000;
        while (!changes.includes(file) && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }

      expect(changes).toEqual(expect.arrayContaining(['add.tool.mts', 'sub.tool.cts']));
    } finally {
      watcher.stop();
    }
  });
});
