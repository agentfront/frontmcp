/**
 * A production server in a bundle for Vercel's edge runtime, whose conditions are `edge-light` and `browser`: it gets the
 * browser build of @frontmcp/utils and has a process.env. It reads its secrets and its other variables there, and one
 * that the project sets for its Node functions, such as REDIS_URL, does not stop it.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-remember plugin-codecall`.
 */
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { bundleEntriesWithSharedChunks, fixtureDir } from './helpers/browser-bundle';

const SECRET = 'a-made-up-secret-of-more-than-32-bytes';
const REMEMBER = ['public', 'remember', 'tools/call', 'remember-colour'];
/** CodeCall keeps its runs in a store of `type: 'auto'`. */
const AUTO_STORE = ['public', 'codecall', 'tools/list'];
const DECORATED = ['public', 'class', 'tools/list'];

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  warnings: string[];
  log: string[];
  requestedHosts: string[];
}

describe('a server on the edge-light build', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'frontmcp-edge-light-'));
    const options = { nodeRequire: true, conditions: ['edge-light', 'browser'], installedPeers: ['@upstash/redis'] };
    await bundleEntriesWithSharedChunks({ server: resolve(fixtureDir, 'edge-light-server.ts') }, outDir, options);
  }, 60_000);

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  function ask(args: string[], env: Record<string, string>): Answer {
    const runner = resolve(__dirname, 'helpers/serve-on-edge-light.mjs');
    const output = execFileSync(process.execPath, [runner, join(outDir, 'server.mjs'), ...args], {
      cwd: outDir,
      encoding: 'utf8',
      env: { NODE_ENV: 'production', ...env },
      timeout: 60_000,
    });
    return JSON.parse(output);
  }

  it('encrypts what Remember keeps with REMEMBER_SECRET, and says when there is none', () => {
    const aboutSecret = (warnings: string[]) => warnings.filter((warning) => warning.includes('REMEMBER_SECRET'));

    const { status, body, warnings } = ask(REMEMBER, { REMEMBER_SECRET: SECRET });
    expect([status, aboutSecret(warnings)]).toEqual([200, []]);
    expect(body).toContain('teal');
    expect(aboutSecret(ask(REMEMBER, { REMEMBER_SECRET: '' }).warnings)).toHaveLength(1);
  });

  it('starts local sign-in with JWT_SECRET, and not with an empty one', () => {
    const signIn = ['local', 'remember', 'tools/list'];

    expect(ask(signIn, { JWT_SECRET: SECRET }).status).toBe(401);
    expect(ask(signIn, { JWT_SECRET: '' })).toMatchObject({
      status: 500,
      body: expect.stringContaining('JWT_SECRET_REQUIRED'),
    });
  });

  it('passes over REDIS_URL where a plugin picks its store, and says what works there', () => {
    const { status, warnings, requestedHosts } = ask(AUTO_STORE, { REDIS_URL: 'redis://127.0.0.1:1' });

    expect([status, requestedHosts]).toEqual([200, []]);
    expect(warnings.filter((warning) => warning.includes('REDIS_URL'))).toEqual([
      expect.stringContaining('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN'),
    ]);
  });

  it('keeps the store of a plugin in Upstash with its two variables', () => {
    const upstash = {
      UPSTASH_REDIS_REST_URL: 'https://state.example.com',
      UPSTASH_REDIS_REST_TOKEN: 'a-made-up-token',
    };

    const { status, requestedHosts } = ask(AUTO_STORE, upstash);

    expect(status).toBe(200);
    expect(new Set(requestedHosts)).toEqual(new Set(['state.example.com']));
  });

  it('starts no server that has only the variables of Vercel KV, as on Node', () => {
    const { status, log } = ask(AUTO_STORE, {
      KV_REST_API_URL: 'https://state.example.com',
      KV_REST_API_TOKEN: 'a-made-up-token',
    });

    expect(status).toBe(503);
    expect(log.join('\n')).toContain('BC2-052');
  });

  it('starts no production server with a short JWT_SECRET, as on Node', () => {
    const listTools = ['public', 'remember', 'tools/list'];

    expect(ask(listTools, { JWT_SECRET: SECRET }).status).toBe(200);
    expect(ask(listTools, { JWT_SECRET: 'short' }).status).toBe(500);
  });

  it('logs at the level of FRONTMCP_LOG_LEVEL, and its startup times with FRONTMCP_PERF', () => {
    const startupTimes = (env: Record<string, string>) => {
      const { status, log } = ask(DECORATED, env);
      return [status, log.some((line) => line.includes('[PERF]'))];
    };

    expect(startupTimes({ DEBUG: '1', FRONTMCP_PERF: '1', FRONTMCP_LOG_LEVEL: 'info' })).toEqual([200, true]);
    expect(startupTimes({ FRONTMCP_PERF: '1' })).toEqual([200, false]);
  });

  it('sends the Content-Security-Policy of the FRONTMCP_CSP_* variables', () => {
    const csp = { FRONTMCP_CSP_ENABLED: '1', FRONTMCP_CSP_DIRECTIVES: "default-src 'self'" };

    const enforced = ask(DECORATED, csp);
    expect([enforced.status, enforced.headers['content-security-policy']]).toEqual([200, "default-src 'self'"]);
    const reported = ask(DECORATED, { ...csp, FRONTMCP_CSP_REPORT_ONLY: '1' });
    expect(reported.headers['content-security-policy-report-only']).toBe("default-src 'self'");
  });

  it('is no longer at the root with FRONTMCP_HTTP_ENTRY_PATH', () => {
    expect(ask(DECORATED, { FRONTMCP_HTTP_ENTRY_PATH: '/mcp' }).status).toBe(404);
  });

  it.each(['FRONTMCP_SERVERLESS', 'FRONTMCP_STDIO'])('starts a class with @FrontMcp with %s set', (flag) => {
    const { status, log } = ask(DECORATED, { [flag]: '1' });

    expect(status).toBe(200);
    expect(log.filter((line) => line.includes('[FrontMCP]'))).toEqual([]);
  });
});
