/**
 * Tests for `loadEntryDecoratorInfo` source-AST scanning (#375 round-2).
 *
 * The runtime-evaluated config object misses env-gated branches like
 * `sqlite: process.env.X ? {...} : undefined` (because the ternary
 * evaluates to undefined when X isn't set), but the bundler still ships
 * the Node-only branch in the worker output. The source-level scanner
 * captures the property names regardless of value evaluation.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Module = require('node:module');
import { loadEntryDecoratorInfo } from '../load-entry-config';

async function makeEntry(source: string): Promise<{ dir: string; entry: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-entry-'));
  const entry = path.join(dir, 'main.ts');
  await writeFile(entry, source);
  return { dir, entry };
}

describe('loadEntryDecoratorInfo — source-AST scan (#375 round-2)', () => {
  it('captures top-level @FrontMcp keys when values are literal objects', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  http: { port: 3000 },
  sqlite: { path: '~/db.sqlite' },
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual(expect.arrayContaining(['http', 'sqlite']));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('captures keys hidden behind env-gated ternaries (the headline #375 case)', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  http: { port: 3000 },
  redis: process.env.REDIS_HOST
    ? { host: process.env.REDIS_HOST, port: parseInt(process.env.REDIS_PORT || '6379', 10) }
    : undefined,
  sqlite: process.env.REDIS_HOST
    ? undefined
    : { path: process.env.FRONTMCP_DB_PATH || '~/.frontegg-bin/data.db' },
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual(expect.arrayContaining(['http', 'redis', 'sqlite']));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not false-match on `sqlite:` inside string literals or comments', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

// sqlite: { path: '~/db.sqlite' }   ← this is in a comment, must be ignored
const note = 'redis: not used here';

@FrontMcp({
  http: { port: 3000 },
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual(['http']);
      expect(info.keysSeenInSource).not.toContain('sqlite');
      expect(info.keysSeenInSource).not.toContain('redis');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns an empty list when there is no @FrontMcp decorator', async () => {
    const { dir, entry } = await makeEntry(`
export default { name: 'plain-config', deployments: [{ target: 'node' }] };
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips nested object keys (only top-level @FrontMcp({...}) keys are captured)', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  http: { sqlite: 'this-is-a-nested-key' },
  cors: { origin: '*' },
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      // sqlite is a nested key inside http: { ... } so it should NOT be reported.
      expect(info.keysSeenInSource).toEqual(expect.arrayContaining(['http', 'cors']));
      expect(info.keysSeenInSource).not.toContain('sqlite');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('loadEntryDecoratorInfo — keys spread into the config', () => {
  it('captures a key inside a parenthesized spread, in either branch of its ternary', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

const base = { http: { port: 3000 } };

@FrontMcp({
  ...base,
  info: { name: 'spread', version: '1.0.0' },
  ...(process.env.REDIS_HOST ? { redis: { host: process.env.REDIS_HOST } } : {}),
  ...(process.env.DB ? {} : { sqlite: { path: '~/db.sqlite' } }),
  ...{ pubsub: { provider: 'redis' } },
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual(expect.arrayContaining(['info', 'redis', 'sqlite', 'pubsub']));
      expect(info.keysSeenInSource).not.toContain('host');
      expect(info.keysSeenInSource).not.toContain('path');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips the keys of a call's argument inside a spread", async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';
import { withDefaults } from './defaults';

@FrontMcp({
  info: { name: 'spread', version: '1.0.0' },
  ...(process.env.X ? withDefaults({ redis: 'not-the-config-key' }) : {}),
})
export default class App {}
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toEqual(['info']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('loadEntryDecoratorInfo — TypeScript entries never reach require() (#537)', () => {
  it('reads the decorator config without emitting a Node ESM load warning', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({ http: { entryPath: '/mcp' } })
export default class App {}
`);
    const warnings: string[] = [];
    const captureWarning = (warning: Error): void => {
      warnings.push(warning.message);
    };
    process.on('warning', captureWarning);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      // Give Node a turn to flush any process warning it queued.
      await new Promise((resolve) => setImmediate(resolve));
      expect(info.keysSeenInSource).toContain('http');
      expect(warnings.filter((m) => /Failed to load the ES module/i.test(m))).toEqual([]);
    } finally {
      process.off('warning', captureWarning);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not require() a .ts entry, so an unresolvable import is not a load path', async () => {
    const { dir, entry } = await makeEntry(`
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({ redis: { host: 'localhost' } })
export default class App {}
`);
    const requireSpy = jest.spyOn(Module.prototype, 'require');
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.keysSeenInSource).toContain('redis');
      const requiredEntryDirectly = requireSpy.mock.calls.some(([id]) => id === entry);
      expect(requiredEntryDirectly).toBe(false);
    } finally {
      requireSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('loadEntryDecoratorInfo — entries that import other TypeScript files (#679)', () => {
  it('reads a config that comes from a relative .ts import', async () => {
    const { dir, entry } = await makeEntry(`
import { http } from './http-options';
import { apps } from './nested/apps';

export default { http, apps };
`);
    await writeFile(path.join(dir, 'http-options.ts'), `export const http: { entryPath: string } = { entryPath: '/decorated' };\n`);
    await mkdir(path.join(dir, 'nested'));
    await writeFile(path.join(dir, 'nested', 'apps.ts'), `export const apps: string[] = ['one'];\n`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.decoratorConfig).toEqual({ http: { entryPath: '/decorated' }, apps: ['one'] });
      expect(info.loadError).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports why the config could not be read instead of failing silently', async () => {
    const { dir, entry } = await makeEntry(`
import { http } from './missing-file';

export default { http };
`);
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.decoratorConfig).toBeUndefined();
      expect(info.loadError).toMatch(/missing-file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('loadEntryDecoratorInfo — the flags the entry loads under (#1041)', () => {
  it('loads the entry as a build reads it, then puts the flags back', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-entry-'));
    const entry = path.join(dir, 'main.js');
    await writeFile(
      entry,
      'module.exports = { extract: process.env.FRONTMCP_SCHEMA_EXTRACT, buildExtract: process.env.FRONTMCP_BUILD_EXTRACT };\n',
    );
    try {
      const info = await loadEntryDecoratorInfo(entry);
      expect(info.decoratorConfig).toEqual({ extract: '1', buildExtract: '1' });
      expect(process.env['FRONTMCP_SCHEMA_EXTRACT']).toBeUndefined();
      expect(process.env['FRONTMCP_BUILD_EXTRACT']).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
