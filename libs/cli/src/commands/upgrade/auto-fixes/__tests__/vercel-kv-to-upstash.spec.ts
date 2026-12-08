import { vercelKvToUpstash } from '../vercel-kv-to-upstash';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/main.ts';
const MANIFEST = '/project/package.json';

function transform(source: string, manifest?: object) {
  const files: Record<string, string> = { [FILE]: source };
  if (manifest) files[MANIFEST] = JSON.stringify(manifest, null, 2) + '\n';
  const { files: out, report } = runOnFiles(vercelKvToUpstash, files);
  return { output: out[FILE], manifest: out[MANIFEST], report };
}

describe('vercel-kv-to-upstash automatic fix (BC2-052)', () => {
  it('turns the redis provider into upstash and names the variables Vercel KV read by default', () => {
    const before = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '',
      '@FrontMcp({',
      '  info,',
      "  redis: { provider: 'vercel-kv', keyPrefix: 'app:' },",
      '})',
      'class Server {}',
      '',
    ].join('\n');
    const after = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '',
      '@FrontMcp({',
      '  info,',
      "  redis: { provider: 'upstash', keyPrefix: 'app:', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] },",
      '})',
      'class Server {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('keeps a url and token the config already passes', () => {
    const source = 'const redis = { provider: "vercel-kv", url: process.env.MY_URL, token: process.env.MY_TOKEN };\n';

    expect(transform(source).output).toBe(
      'const redis = { provider: "upstash", url: process.env.MY_URL, token: process.env.MY_TOKEN };\n',
    );
  });

  it('renames a vercelKv storage block to upstash, and adds the connection a storage config left to the defaults', () => {
    const source = [
      "const store = await createStorage({ type: 'vercel-kv', vercelKv: { keyPrefix: 'x:' } });",
      "const tasks = { storage: { type: 'vercel-kv' } };",
      'const vault = { storage: { vercelKv: { url, token } } };',
      '',
    ].join('\n');
    const expected = [
      "const store = await createStorage({ type: 'upstash', upstash: { keyPrefix: 'x:', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } });",
      "const tasks = { storage: { type: 'upstash', upstash: { url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } } };",
      'const vault = { storage: { upstash: { url, token } } };',
      '',
    ].join('\n');

    expect(transform(source).output).toBe(expected);
  });

  it("gives a plugin's flat options their url and token, and the skills cache provider too", () => {
    const source = [
      "RememberPlugin.init({ type: 'vercel-kv' });",
      "const cache = { enabled: true, redis: { provider: '@vercel/kv', url: 'https://kv.example' } };",
      '',
    ].join('\n');
    const expected = [
      "RememberPlugin.init({ type: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] });",
      "const cache = { enabled: true, redis: { provider: 'upstash', url: 'https://kv.example', token: process.env['KV_REST_API_TOKEN'] } };",
      '',
    ].join('\n');

    expect(transform(source).output).toBe(expected);
  });

  it('adds @upstash/redis beside @vercel/kv in the package it changed', () => {
    const { manifest } = transform("const redis = { provider: 'vercel-kv', url, token };\n", {
      name: 'server',
      dependencies: { '@frontmcp/sdk': '^1.15.0', '@vercel/kv': '^3.0.0' },
    });

    expect(JSON.parse(manifest)).toEqual({
      name: 'server',
      dependencies: { '@frontmcp/sdk': '^1.15.0', '@vercel/kv': '^3.0.0', '@upstash/redis': '^1.34.0' },
    });
  });

  it('reports a block it cannot see into, and leaves unrelated code alone', () => {
    const source = [
      "const a = { type: 'vercel-kv', ...rest };",
      'const b = { vercelKv: options };',
      "const c = { provider: 'redis', host: 'vercel-kv.internal' };",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(
      ["const a = { type: 'upstash', ...rest };", 'const b = { upstash: options };', source.split('\n')[2], ''].join(
        '\n',
      ),
    );
    expect(report.notes.map((note) => note.line)).toEqual([1, 2]);
  });

  it('follows options held in a variable to the plugin or storage call that takes them', () => {
    const source = [
      "const remember = { type: 'vercel-kv' as const };",
      'RememberPlugin.init(remember);',
      "const store = { type: 'vercel-kv' } satisfies StorageConfig;",
      'await createStorage(store);',
      '',
    ].join('\n');
    const expected = [
      "const remember = { type: 'upstash' as const, url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] };",
      'RememberPlugin.init(remember);',
      "const store = { type: 'upstash', upstash: { url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } } satisfies StorageConfig;",
      'await createStorage(store);',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(expected);
    expect(report.notes).toEqual([]);
  });

  it('notes a config whose consumer is not in the file, and adds no connection to it', () => {
    const source = [
      "export const options = { type: 'vercel-kv' };",
      "const either = { type: 'vercel-kv' };",
      'RememberPlugin.init(either);',
      'await createStorage(either);',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source.replace(/vercel-kv/g, 'upstash'));
    expect(report.notes.map((note) => [note.line, note.message])).toEqual([
      [1, expect.stringContaining('consumer is not in this file')],
      [2, expect.stringContaining('consumer is not in this file')],
    ]);
  });

  it('expands a shorthand vercelKv block to upstash, and notes it', () => {
    const source = "const store = await createStorage({ type: 'vercel-kv', vercelKv });\n";

    const { output, report } = transform(source);

    expect(output).toBe("const store = await createStorage({ type: 'upstash', upstash: vercelKv });\n");
    expect(report.notes).toEqual([
      expect.objectContaining({ line: 1, message: expect.stringContaining('KV_REST_API_URL') }),
    ]);
  });

  it('adds @upstash/redis on a rerun, when an earlier run wrote the source but not the package.json', () => {
    const { manifest, report } = transform(
      "RememberPlugin.init({ type: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] });\n",
      { name: 'server', dependencies: { '@vercel/kv': '^3.0.0' } },
    );

    expect(JSON.parse(manifest).dependencies).toEqual({ '@vercel/kv': '^3.0.0', '@upstash/redis': '^1.34.0' });
    expect(report.changedFiles).toEqual([MANIFEST]);
  });

  it('leaves a package that names no Upstash store and changed nothing alone', () => {
    const { manifest } = transform("const store = { type: 'redis' };\n", {
      name: 'server',
      dependencies: { '@vercel/kv': '^3.0.0' },
    });

    expect(JSON.parse(manifest).dependencies).toEqual({ '@vercel/kv': '^3.0.0' });
  });
});
