import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { localeFilesOf } = require('../../esbuild.zod') as {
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
