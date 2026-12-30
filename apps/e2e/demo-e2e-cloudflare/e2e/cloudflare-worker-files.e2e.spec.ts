/**
 * E2E: what a server built with `frontmcp build --target cloudflare` reads from files on Node, its `{ file }` widgets,
 * its `auth.ui` pages and the files of its skills, is in its Worker: on the default compatibility date and a current one,
 * with workerd's file system and without it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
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
const SECRET_RECORDER = path.join(__dirname, 'helpers', 'record-jwt-secret.cjs');

const RUNTIMES = [
  { runtime: 'the default compatibility date', date: '2024-11-11', flags: [] },
  { runtime: 'a current date', date: '2026-12-01', flags: [] },
  { runtime: 'a current date without a file system', date: '2026-12-01', flags: ['disable_nodejs_fs_module'] },
];

/** A `client_id` that would end the script of a page that does not escape it. */
const CLIENT_ID = 'shop</script><script>alert(1)</script>';
const REDIRECT_URI = 'http://127.0.0.1:9/callback';
// The example pair of RFC 7636
const CODE_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CODE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

/** The page of a sign-in, and the browser it was opened in. */
interface SignInPage {
  html: string;
  policy: string;
  cookie: string;
  /** What the server gives a page of the project; undefined on a built-in page. */
  state?: Record<string, string>;
}

interface Reply {
  result?: {
    content?: Array<{ text?: string }>;
    _meta?: { 'ui/html'?: string };
    structuredContent?: unknown;
    contents?: Array<{ mimeType: string; text?: string; blob?: string }>;
    skills?: Array<{ uri: string; resources: Array<{ uri: string; digest: string; size: number }> }>;
  };
  error?: { code: number; message: string };
}

interface Build {
  output: string;
  projectDir: string;
  outDir: string;
  /** Each `JWT_SECRET` the build gave itself, and `''` for each one it took away. */
  secrets: string[];
}

/** Builds as a user's shell does: without the `NODE_ENV` of Jest, and without the secrets that only the server has. */
function build(projectDir: string, target: string): Build {
  const { NODE_ENV: _nodeEnv, JWT_SECRET: _jwtSecret, ...env } = process.env;
  const outDir = path.join(projectDir, 'dist', target);
  fs.rmSync(outDir, { recursive: true, force: true });
  const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-recorded-secrets-'));
  const recordFile = path.join(recordDir, 'secrets');
  try {
    const { status, stdout, stderr } = spawnSync('node', [FRONTMCP_BIN, 'build', '--target', target], {
      cwd: projectDir,
      env: {
        ...env,
        FRONTMCP_LOG_LEVEL: 'error',
        NO_COLOR: '1',
        NODE_OPTIONS: `--require ${SECRET_RECORDER}`,
        RECORDED_SECRETS_FILE: recordFile,
      },
      encoding: 'utf8',
    });
    const output = `${stdout}${stderr}`;
    if (status !== 0) throw new Error(output);
    const secrets = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, 'utf8').split('\n').slice(0, -1) : [];
    return { output, projectDir, outDir, secrets };
  } finally {
    fs.rmSync(recordDir, { recursive: true, force: true });
  }
}

/** A small project below the fixture's output that signs its users in; `main.ts` compiles to CommonJS too. */
function writeSignInProject(name: string, files: { widget?: string; instructions?: string } = {}): string {
  const projectDir = path.join(FIXTURE_DIR, 'dist', name);
  const ui = files.widget ? `ui: { template: { file: '${files.widget}' } }, ` : '';
  const instructions = files.instructions ? `{ file: '${files.instructions}' }` : `'Count twice.'`;
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const compilerOptions = {
    target: 'es2022',
    module: 'commonjs',
    moduleResolution: 'node10',
    ignoreDeprecations: '6.0',
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    skipLibCheck: true,
  };
  const contents = {
    'package.json': JSON.stringify({ name, version: '1.0.0', main: 'main.ts' }),
    'tsconfig.json': JSON.stringify({ compilerOptions, files: ['main.ts'] }),
    'frontmcp.config.js': `module.exports = { name: '${name}', entry: './main.ts', deployments: [{ target: 'node' }] };`,
    'main.ts': `import 'reflect-metadata';
import { App, FrontMcp, skill, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'stock', description: 'Counts the stock', inputSchema: {}, ${ui}})
class StockTool extends ToolContext {
  async execute() {
    return 'plenty';
  }
}

const counting = skill({ name: 'counting', description: 'Count the stock', instructions: ${instructions} });

@App({ id: 'store', name: 'Store', tools: [StockTool], skills: [counting] })
class StoreApp {}

@FrontMcp({
  info: { name: '${name}', version: '1.0.0' },
  apps: [StoreApp],
  auth: { mode: 'local', requireRegisteredClients: false, requireEmail: false, login: { unverified: true } },
  http: { entryPath: '/mcp' },
  skillsConfig: { enabled: true },
})
export default class Server {}
`,
  };
  for (const [file, content] of Object.entries(contents)) fs.writeFileSync(path.join(projectDir, file), content);
  return projectDir;
}

/** What all files of a folder hold. */
function contentsOf(dir: string): string {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

/** Each start of the server in a build has a secret of its own, taken away again, and written and printed nowhere. */
function expectNoSecretOf({ output, projectDir, secrets }: Build): void {
  const standIns = secrets.filter((secret) => secret !== '');
  expect(standIns.length).toBeGreaterThan(0);
  expect(new Set(standIns).size).toBe(standIns.length);
  expect(secrets).toEqual(standIns.flatMap(() => [expect.stringMatching(/^[0-9a-f]{64}$/), '']));

  const written = contentsOf(projectDir);
  for (const standIn of standIns) {
    const encoded = [
      standIn,
      Buffer.from(standIn, 'hex').toString('base64'),
      Buffer.from(standIn).toString('base64url'),
    ];
    expect(encoded.filter((trace) => written.includes(trace) || output.includes(trace))).toEqual([]);
  }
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
  private accessToken?: Promise<string>;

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
        bindings: {
          MCP_SESSION_SECRET: 'cf-worker-files-e2e-session-secret-0123456789',
          JWT_SECRET: 'cf-worker-files-e2e-signing-secret-0123456789',
        },
        handleStructuredLogs: ({ message }) => log.push(message),
      }),
    );
    await miniflare.ready;
    return new LocalWorker(miniflare, log);
  }

  async rpc(method: string, params: Record<string, unknown>, clientName = 'e2e'): Promise<Reply> {
    const target = params['name'] ?? params['uri'];
    this.accessToken ??= this.signIn();
    const response = await this.miniflare.dispatchFetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await this.accessToken}`,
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

  async openSignIn(): Promise<SignInPage> {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      code_challenge_method: 'S256',
      state: 'the-state',
    });
    const response = await this.miniflare.dispatchFetch(`http://localhost/oauth/authorize?${query}`);
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
    const html = await response.text();
    const [, state] = /window\["__FRONTMCP_AUTH__"\] = (.*);<\/script>/.exec(html) ?? [];
    return {
      html,
      state: state === undefined ? undefined : (JSON.parse(state) as Record<string, string>),
      policy: response.headers.get('content-security-policy') ?? '',
      cookie: cookies.join('; '),
    };
  }

  /** Answers a sign-in page, and gives the status and where the browser is sent. */
  async answerSignIn(cookie: string, fields: Record<string, string>): Promise<{ status: number; location: string }> {
    const response = await this.miniflare.dispatchFetch('http://localhost/oauth/callback', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost', cookie },
      body: new URLSearchParams(fields).toString(),
    });
    return { status: response.status, location: response.headers.get('location') ?? '' };
  }

  /** Signs a user in with the page the server serves, and gives the access token. */
  private async signIn(): Promise<string> {
    const { html, state, cookie } = await this.openSignIn();
    const fields: Record<string, string> = state
      ? { pending_auth_id: state['pendingAuthId'], csrf: state['csrfToken'] }
      : { pending_auth_id: /name="pending_auth_id" value="([^"]+)"/.exec(html)?.[1] ?? '' };
    const { location } = await this.answerSignIn(cookie, fields);
    const response = await this.miniflare.dispatchFetch('http://localhost/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code: new URL(location).searchParams.get('code') ?? '',
        code_verifier: CODE_VERIFIER,
      }).toString(),
    });
    return ((await response.json()) as { access_token: string }).access_token;
  }

  stop(): Promise<void> {
    return this.miniflare.dispose();
  }
}

describe('the widget and skill files of a server on Cloudflare Workers (workerd)', () => {
  let workerBuild: Build;
  let buildOutput: string;
  let bundleDir: string;

  beforeAll(() => {
    workerBuild = build(FIXTURE_DIR, 'cloudflare');
    buildOutput = workerBuild.output;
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
      /src\/auth\/sign-in\.tsx \(auth\.ui page\): [\d.]+ kB/,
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
    const output = contentsOf(workerBuild.outDir);

    expect(output).toContain('/frontmcp-project/src/skills/handbook/SKILL.md');
    expect(output).not.toContain(ROOT_DIR);
    expect(output).not.toContain(os.homedir());
  });

  it('holds nothing of the secret the build started the server with', () => expectNoSecretOf(workerBuild));

  it.each(['node', 'vercel'])('builds for %s in the same shell, and leaves nothing of its secret', (target) => {
    const other = build(writeSignInProject('sign-in-project'), target);

    expectNoSecretOf(other);
    const manifest = fs.readFileSync(path.join(other.outDir, 'frontmcp.manifest.json'), 'utf8');
    expect((JSON.parse(manifest) as { tools: Array<{ name: string }> }).tools.map(({ name }) => name)).toEqual([
      'stock',
    ]);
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

    it('serves the same files through the read_skill tool', async () => {
      const readSkill = async (args: Record<string, string>) =>
        (await worker.rpc('tools/call', { name: 'read_skill', arguments: args })).result?.content?.[0];
      const onDisk = (file: string) => fs.readFileSync(path.join(SKILLS_DIR, 'handbook', file));

      expect((await readSkill({ name: 'handbook' }))?.text).toBe(onDisk('SKILL.md').toString());
      expect((await readSkill({ name: 'handbook', file: 'references/style.md' }))?.text).toBe(
        onDisk('references/style.md').toString(),
      );
      expect(await readSkill({ name: 'handbook', file: 'assets/logo.png' })).toEqual({
        type: 'image',
        data: onDisk('assets/logo.png').toString('base64'),
        mimeType: 'image/png',
      });
      expect((await readSkill({ name: 'handbook', file: '../review/review.md' }))?.text).toContain('has no file');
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

    it('serves the sign-in page of the server, with what it injects escaped and a policy of its own', async () => {
      const { html, state, policy } = await worker.openSignIn();

      expect(html).toContain(' in to the shop');
      expect(html).toContain('https://esm.sh/');
      expect(html).not.toContain('</script><script>alert(1)');
      expect(state).toMatchObject({ slot: 'login', clientName: CLIENT_ID });
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain('https://esm.sh');
    });

    it('signs a user in with that page, and refuses an answer without its token', async () => {
      const { state, cookie } = await worker.openSignIn();
      const fields = { pending_auth_id: state?.['pendingAuthId'] ?? '' };

      expect((await worker.answerSignIn(cookie, fields)).status).toBe(400);
      const { status, location } = await worker.answerSignIn(cookie, { ...fields, csrf: state?.['csrfToken'] ?? '' });
      expect(status).toBe(302);
      expect(location).toMatch(/^http:\/\/127\.0\.0\.1:9\/callback\?.*code=/);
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
    fs.rmSync(path.join(projectDir, 'src', 'auth', 'sign-in.tsx'));
    const handbook = path.join(projectDir, 'src', 'skills', 'handbook');
    fs.writeFileSync(path.join(handbook, '.env.local'), 'NAME=value\n');
    fs.symlinkSync(path.join(FIXTURE_DIR, 'package.json'), path.join(handbook, 'package.json'));
    fs.symlinkSync('../review-notes/notes.md', path.join(handbook, 'neighbour.md'));
    buildOutput = build(projectDir, 'cloudflare').output;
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
      'not bundled for auth.ui page "login": src/auth/sign-in.tsx does not exist.',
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
    expect(worker.log.join('\n')).toContain('The FileSource "./src/shared/missing.widget.tsx" is not in this bundle.');
    const { result } = await worker.rpc('skills/list', {});
    const handbook = result?.skills?.find(({ uri }) => uri === 'skill://handbook/SKILL.md');
    expect(handbook?.resources.map(({ uri }) => uri)).toEqual([
      'skill://handbook/SKILL.md',
      'skill://handbook/LICENSE',
      'skill://handbook/assets/logo.png',
      'skill://handbook/references/style.md',
    ]);
  });

  it('serves the built-in sign-in page in place of the missing one, and signs a user in with it', async () => {
    const { html, policy, cookie } = await worker.openSignIn();
    const [, pendingAuthId] = /name="pending_auth_id" value="([^"]+)"/.exec(html) ?? [];

    expect(html).not.toContain('__FRONTMCP_AUTH__');
    expect(html).not.toContain('<script>alert(1)');
    expect(policy).toContain("frame-ancestors 'none'");
    expect(worker.log.join('\n')).toContain('The FileSource "/frontmcp-project/src/auth/sign-in.tsx" is not in');

    expect((await worker.answerSignIn('', { pending_auth_id: pendingAuthId })).status).toBe(400);
    const { status, location } = await worker.answerSignIn(cookie, { pending_auth_id: pendingAuthId });
    expect(status).toBe(302);
    expect(location).toMatch(/^http:\/\/127\.0\.0\.1:9\/callback\?.*code=/);
  });
});

describe('a server that names only files the build cannot bundle', () => {
  let buildOutput: string;
  let bundleDir: string;
  let worker: LocalWorker;

  beforeAll(async () => {
    const files = { widget: './missing.widget.tsx', instructions: './secrets/counting.md' };
    const projectDir = writeSignInProject('no-files-project', files);
    fs.mkdirSync(path.join(projectDir, 'secrets'));
    fs.writeFileSync(path.join(projectDir, 'secrets', 'counting.md'), 'Count twice.');
    buildOutput = build(projectDir, 'cloudflare').output;
    bundleDir = bundleWorker(projectDir);
    worker = await LocalWorker.start(bundleDir, '2024-11-11', []);
  }, 170000);

  afterAll(async () => {
    await worker?.stop();
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  it('says so in the output of the build and in the log of the Worker', async () => {
    expect(buildOutput).toContain('not bundled for tool "store.stock": missing.widget.tsx does not exist.');
    expect(buildOutput).toContain(
      'not bundled for skill "store:counting": secrets/counting.md is named like a secret.',
    );
    expect(buildOutput).not.toContain('bundled the files the server names');

    const { result } = await worker.rpc('tools/call', { name: 'stock', arguments: {} });
    expect(result?.content?.[0].text).toContain('plenty');
    await worker.read('skill://counting/SKILL.md');
    const log = worker.log.join('\n');
    expect(log).toContain('The FileSource "./missing.widget.tsx" is not in this bundle.');
    expect(log).toContain('no such file in this bundle');
  });
});
