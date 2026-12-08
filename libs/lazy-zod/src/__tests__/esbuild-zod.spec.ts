import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildZod, localeFilesOf } = require('../../esbuild.zod') as {
  buildZod: (outdir: string) => Promise<void>;
  localeFilesOf: (source: string) => Record<string, string>;
};

const localesIndex = readFileSync(
  join(require.resolve('zod/package.json'), '..', 'v4', 'locales', 'index.cjs'),
  'utf8',
);

describe('localeFilesOf', () => {
  it("reads the file of every locale zod's index exports", () => {
    const files = localeFilesOf(localesIndex);
    const { locales } = require('zod') as { locales: Record<string, unknown> };

    expect(Object.keys(files).sort()).toEqual(Object.keys(locales).sort());
    expect(files).toMatchObject({ en: 'en', fr: 'fr', frCA: 'fr-CA', zhCN: 'zh-CN', ptBR: 'pt-BR' });
  });

  it('refuses an index it does not recognize', () => {
    expect(() => localeFilesOf('module.exports = {};')).toThrow("zod's locales index has an unknown layout");
  });
});

describe('buildZod', () => {
  it('writes every file into an output folder that does not exist yet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lazy-zod-build-'));
    const outdir = join(root, 'dist');
    try {
      await buildZod(outdir);
      for (const file of ['zod.js', 'zod.LICENSE', 'zod.d.ts', join('esm', 'zod.mjs')]) {
        expect(existsSync(join(outdir, file))).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
