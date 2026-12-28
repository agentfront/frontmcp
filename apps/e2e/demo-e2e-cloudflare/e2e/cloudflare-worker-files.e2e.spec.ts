/**
 * E2E: what a server built with `frontmcp build --target cloudflare` reads from files on Node, its `{ file }` widgets
 * and the files of its skills, is in its Worker: on the default compatibility date and a current one, with workerd's
 * file system and without it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-worker-files');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const SKILLS_DIR = path.join(FIXTURE_DIR, 'src', 'skills');

const RUNTIMES = [
  { runtime: 'the default compatibility date', date: '2024-11-11', flags: [] },
  { runtime: 'a current date', date: '2026-12-01', flags: [] },
  { runtime: 'a current date without a file system', date: '2026-12-01', flags: ['disable_nodejs_fs_module'] },
];

interface Reply {
  result?: {
    _meta?: { 'ui/html'?: string };
    structuredContent?: unknown;
    contents?: Array<{ mimeType: string; text?: string; blob?: string }>;
    skills?: Array<{ uri: string; resources: Array<{ uri: string; digest: string; size: number }> }>;
  };
  error?: { code: number; message: string };
}

function buildWorker(projectDir: string): string {
  return execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
    cwd: projectDir,
    env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error', NO_COLOR: '1' },
    encoding: 'utf8',
  });
}

function bundleWorker(projectDir: string): string {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-worker-files-'));
  execFileSync(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: projectDir,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
    stdio: 'pipe',
  });
  return bundleDir;
}

function digestOf(bytes: Buffer): { digest: string; size: number } {
  return { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.byteLength };
}

class LocalWorker {
  private constructor(
    private readonly miniflare: Miniflare,
    readonly log: string[],
  ) {}

  static async start(bundleDir: string, date: string, flags: string[]): Promise<LocalWorker> {
    const log: string[] = [];
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: bundleDir,
        modules: [{ type: 'ESModule', path: path.join(bundleDir, 'index.js') }],
        compatibilityDate: date,
        compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env', ...flags],
        bindings: { MCP_SESSION_SECRET: 'cf-worker-files-e2e-session-secret-0123456789' },
        handleStructuredLogs: ({ message }) => log.push(message),
      }),
    );
    await miniflare.ready;
    return new LocalWorker(miniflare, log);
  }

  async rpc(method: string, params: Record<string, unknown>, clientName = 'e2e'): Promise<Reply> {
    const target = params['name'] ?? params['uri'];
    const response = await this.miniflare.dispatchFetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(target === undefined ? {} : { 'mcp-name': String(target) }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const body = await response.text();
    const data = body.split('\n').find((line) => line.startsWith('data:'));
    return JSON.parse(data ? data.slice('data:'.length) : body) as Reply;
  }

  async pageOf(tool: string, clientName?: string): Promise<string> {
    const { result } = await this.rpc('tools/call', { name: tool, arguments: { total: 7 } }, clientName);
    expect(result?.structuredContent).toEqual({ total: 7 });
    return result?._meta?.['ui/html'] ?? `no page. Worker log:\n${this.log.join('\n').slice(-3000)}`;
  }

  async read(uri: string): Promise<Buffer | string | undefined> {
    const { result, error } = await this.rpc('resources/read', { uri });
    const content = result?.contents?.[0];
    if (content?.blob !== undefined) return Buffer.from(content.blob, 'base64');
    return content?.text ?? error?.message;
  }

  stop(): Promise<void> {
    return this.miniflare.dispose();
  }
}

describe('the widget and skill files of a server on Cloudflare Workers (workerd)', () => {
  let buildOutput: string;
  let bundleDir: string;

  beforeAll(() => {
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    buildOutput = buildWorker(FIXTURE_DIR);
    bundleDir = bundleWorker(FIXTURE_DIR);
  }, 170000);

  afterAll(() => fs.rmSync(bundleDir, { recursive: true, force: true }));

  it('names each file it bundled with its size, and the size of all', () => {
    expect(buildOutput).toMatch(/bundled the files the server names, [\d.]+ kB:/);
    for (const line of [
      /src\/sales\/report\.widget\.tsx \(widget, React from the CDN\): [\d.]+ kB/,
      /src\/sales\/report\.widget\.tsx \(widget, React in the page\): [\d.]+ kB/,
      /src\/support\/welcome\.widget\.tsx \(widget, React from the CDN, hydrated\): [\d.]+ kB/,
      /src\/skills\/handbook\/assets\/logo\.png \(skill\): [\d.]+ kB/,
    ]) {
      expect(buildOutput).toMatch(line);
    }
    expect(buildOutput.match(/counter\.widget\.tsx/g)).toHaveLength(1);
    expect(buildOutput).not.toContain('not bundled');
  });

  it('writes the server manifest from the same boot', () => {
    const manifest = fs.readFileSync(path.join(FIXTURE_DIR, 'dist/cloudflare/frontmcp.manifest.json'), 'utf8');
    expect((JSON.parse(manifest) as { skills: Array<{ name: string }> }).skills.map(({ name }) => name)).toEqual([
      'handbook',
      'review',
      'review-notes',
    ]);
  });

  it('holds no folder of the machine that built it', () => {
    const output = fs
      .readdirSync(path.join(FIXTURE_DIR, 'dist/cloudflare'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
      .join('\n');

    expect(output).toContain('/frontmcp-project/src/skills/handbook/SKILL.md');
    expect(output).not.toContain(ROOT_DIR);
    expect(output).not.toContain(os.homedir());
  });

  describe.each(RUNTIMES)('on $runtime', ({ date, flags }) => {
    let worker: LocalWorker;

    beforeAll(async () => {
      worker = await LocalWorker.start(bundleDir, date, flags);
    }, 60000);

    afterAll(() => worker?.stop());

    it('gives two tools of one name in two apps each its own widget', async () => {
      const [sales, support] = [await worker.pageOf('sales.report'), await worker.pageOf('support.report')];

      expect(sales).toContain('widget of sales');
      expect(sales).not.toContain('widget of support');
      expect(support).toContain('widget of support');
      expect(support).not.toContain('widget of sales');
    });

    it('gives the tools of a factory the widget they share', async () => {
      for (const tool of ['count_orders', 'count_tickets']) {
        expect(await worker.pageOf(tool)).toContain('shared counter');
      }
    });

    it('gives Claude a page that holds React, and other clients one that loads it', async () => {
      const [forClaude, forOthers] = [
        await worker.pageOf('sales.report', 'claude-ai'),
        await worker.pageOf('sales.report'),
      ];

      expect(forClaude).toContain('widget of sales');
      expect(forClaude).not.toContain('type="importmap"');
      expect(forOthers).toContain('type="importmap"');
      expect(forClaude.length).toBeGreaterThan(forOthers.length + 100_000);
    });

    it('renders a hydrated widget on the server with the data of the call', async () => {
      const page = await worker.pageOf('welcome');

      expect(page).toMatch(/<div id="root"><h1>rendered on the server: (<!-- -->)?7<\/h1><\/div>/);
      expect(page).toContain('https://api.example.com');
    });

    it('lists each skill file with the digest and size of its bytes on disk', async () => {
      const { result } = await worker.rpc('skills/list', {});
      const handbook = result?.skills?.find(({ uri }) => uri === 'skill://handbook/SKILL.md');
      const expected = ['SKILL.md', 'LICENSE', 'assets/logo.png', 'references/style.md'].map((file) => ({
        uri: `skill://handbook/${file}`,
        ...digestOf(fs.readFileSync(path.join(SKILLS_DIR, 'handbook', file))),
      }));

      expect(result?.skills).toHaveLength(3);
      expect(handbook?.resources).toEqual(expected);
    });

    it('serves the files of a skill folder byte for byte', async () => {
      const onDisk = (file: string) => fs.readFileSync(path.join(SKILLS_DIR, 'handbook', file));

      expect(await worker.read('skill://handbook/SKILL.md')).toBe(onDisk('SKILL.md').toString());
      expect(await worker.read('skill://handbook/assets/logo.png')).toEqual(onDisk('assets/logo.png'));
      expect(await worker.read('skill://handbook/LICENSE')).toEqual(onDisk('LICENSE'));
    });

    it('serves the instructions, references and scripts of a skill declared in code', async () => {
      const skillMd = await worker.read('skill://review/SKILL.md');

      expect(skillMd).toContain('Read the diff twice — then comment.');
      expect(skillMd).toContain('| `checklist` | What to look for |');
      expect(await worker.read('skill://review/references/checklist.md')).toBe('\nLook for missing tests.\n');
      expect(await worker.read('skill://review/scripts/lint.sh')).toBe('#!/bin/sh\necho "lint"\n');
      expect(await worker.read('skill://review-notes/SKILL.md')).toContain(
        'Notes that only the author of a review reads.',
      );
    });

    it('answers for a file a skill does not have as Node does', async () => {
      expect(await worker.read('skill://handbook/references/missing.md')).toBe(
        'Resource not found: skill://handbook/references/missing.md',
      );
    });
  });
});

describe('a server that names files the build cannot bundle', () => {
  // Below the ignored `dist`, where the packages of the repository still resolve
  const projectDir = path.join(FIXTURE_DIR, 'dist', 'left-out');
  let buildOutput: string;
  let bundleDir: string;
  let worker: LocalWorker;

  beforeAll(async () => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    for (const name of ['src', 'frontmcp.config.js', 'package.json', 'tsconfig.json', 'wrangler.toml']) {
      fs.cpSync(path.join(FIXTURE_DIR, name), path.join(projectDir, name), { recursive: true });
    }
    const main = path.join(projectDir, 'src', 'main.ts');
    const code = fs.readFileSync(main, 'utf8');
    const withMissingWidget = code.replace('./src/shared/counter.widget.tsx', './src/shared/missing.widget.tsx');
    fs.writeFileSync(main, `${withMissingWidget}\nconsole.log('the server was loaded');\n`);
    const handbook = path.join(projectDir, 'src', 'skills', 'handbook');
    fs.writeFileSync(path.join(handbook, '.env.local'), 'NAME=value\n');
    fs.symlinkSync(path.join(FIXTURE_DIR, 'package.json'), path.join(handbook, 'package.json'));
    fs.symlinkSync('../review-notes/notes.md', path.join(handbook, 'neighbour.md'));
    buildOutput = buildWorker(projectDir);
    bundleDir = bundleWorker(projectDir);
    worker = await LocalWorker.start(bundleDir, '2024-11-11', []);
  }, 170000);

  afterAll(async () => {
    await worker?.stop();
    fs.rmSync(bundleDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('says which it left out, for which tool or skill, and why', () => {
    for (const line of [
      'not bundled for tool "sales.count_orders": src/shared/missing.widget.tsx does not exist.',
      'not bundled for skill "sales:handbook": src/skills/handbook/.env.local is named like a secret.',
      'not bundled for skill "sales:handbook": src/skills/handbook/package.json is behind a link that leaves the project folder.',
      `skill "sales:handbook" does not serve its file neighbour.md, as on Node: a link in it leaves the skill's folder.`,
    ]) {
      expect(buildOutput).toContain(line);
    }
  });

  it('loads the server once to read it, for its files and its manifest', () => {
    expect(buildOutput.match(/the server was loaded/g)).toHaveLength(1);
    expect(fs.existsSync(path.join(projectDir, 'dist/cloudflare/frontmcp.manifest.json'))).toBe(true);
  });

  it('serves the rest, and the log of the Worker names the missing widget', async () => {
    expect(await worker.pageOf('support.report')).toContain('widget of support');
    expect(await worker.pageOf('count_orders')).toContain('no page');
    expect(worker.log.join('\n')).toContain(
      'The FileSource widget "./src/shared/missing.widget.tsx" is not in this bundle.',
    );
    const { result } = await worker.rpc('skills/list', {});
    const handbook = result?.skills?.find(({ uri }) => uri === 'skill://handbook/SKILL.md');
    expect(handbook?.resources.map(({ uri }) => uri)).toEqual([
      'skill://handbook/SKILL.md',
      'skill://handbook/LICENSE',
      'skill://handbook/assets/logo.png',
      'skill://handbook/references/style.md',
    ]);
  });
});
