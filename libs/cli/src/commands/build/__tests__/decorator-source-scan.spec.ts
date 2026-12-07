import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { readFile } from '@frontmcp/utils';

import { readDecoratorStringLiteral, readEntryDecoratorStringLiteral } from '../decorator-source-scan';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, readFile: jest.fn(actual.readFile) };
});

const PATH = ['redis', 'provider'] as const;

describe('readDecoratorStringLiteral (#680)', () => {
  it('reads a literal redis.provider', () => {
    const source = `
      import { FrontMcp } from '@frontmcp/sdk';
      import { App } from './app'; // a sibling .ts file the build could not evaluate
      @FrontMcp({
        info: { name: 'x', version: '1.0.0' },
        apps: [App],
        redis: { provider: 'upstash', url: process.env.KV_URL },
      })
      export default class Server {}
    `;
    expect(readDecoratorStringLiteral(source, PATH)).toBe('upstash');
  });

  it('accepts quoted keys, double quotes, `as const` and a plain template literal', () => {
    expect(readDecoratorStringLiteral(`@FrontMcp({ 'redis': { "provider": "upstash" as const } })`, PATH)).toBe(
      'upstash',
    );
    expect(readDecoratorStringLiteral('@FrontMcp({ redis: { provider: `upstash` } })', PATH)).toBe('upstash');
  });

  it('reads the provider after other nested values', () => {
    const source = `@FrontMcp({ http: { cors: { origin: ['a', 'b'] } }, redis: { keyPrefix: 'p:', provider: 'redis', host: 'h' } })`;
    expect(readDecoratorStringLiteral(source, PATH)).toBe('redis');
  });

  it.each([
    ['a variable', `@FrontMcp({ redis: redisConfig })`],
    ['a ternary', `@FrontMcp({ redis: process.env.X ? { provider: 'upstash' } : undefined })`],
    ['a computed provider', `@FrontMcp({ redis: { provider: process.env.PROVIDER } })`],
    ['a provider followed by an expression', `@FrontMcp({ redis: { provider: 'upstash' + suffix } })`],
    ['an interpolated template', '@FrontMcp({ redis: { provider: `${kind}` } })'],
    ['no redis', `@FrontMcp({ info: { name: 'x', version: '1' } })`],
    ['a nested provider only', `@FrontMcp({ tasks: { redis: { provider: 'upstash' } } })`],
    ['no decorator', `export const config = { redis: { provider: 'upstash' } };`],
  ])('answers undefined for %s', (_label, source) => {
    expect(readDecoratorStringLiteral(source, PATH)).toBeUndefined();
  });

  it('ignores commented-out and string look-alikes', () => {
    const source = `
      // @FrontMcp({ redis: { provider: 'upstash' } })
      /* redis: { provider: 'upstash' } */
      const note = "redis: { provider: 'upstash' }";
      @FrontMcp({ redis: { host: 'localhost' } })
      class S {}
    `;
    expect(readDecoratorStringLiteral(source, PATH)).toBeUndefined();
  });

  it('answers undefined for an empty path', () => {
    expect(readDecoratorStringLiteral(`@FrontMcp({ redis: {} })`, [])).toBeUndefined();
  });

  it('reads the entry file, and answers undefined when it is missing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decorator-scan-'));
    try {
      const entry = path.join(dir, 'main.ts');
      fs.writeFileSync(entry, `@FrontMcp({ redis: { provider: 'upstash' } }) class S {}`);
      await expect(readEntryDecoratorStringLiteral(entry, PATH)).resolves.toBe('upstash');
      await expect(readEntryDecoratorStringLiteral(path.join(dir, 'missing.ts'), PATH)).resolves.toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the entry through the @frontmcp/utils filesystem helpers', async () => {
    jest.mocked(readFile).mockResolvedValueOnce(`@FrontMcp({ redis: { provider: 'upstash' } }) class S {}`);

    await expect(readEntryDecoratorStringLiteral('/virtual/main.ts', PATH)).resolves.toBe('upstash');
    expect(readFile).toHaveBeenCalledWith('/virtual/main.ts', 'utf8');
  });
});
