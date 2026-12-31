/**
 * A production server in a bundle for Vercel's edge runtime, whose conditions are `edge-light` and `browser`: it gets the
 * browser build of @frontmcp/utils and has a process.env. It reads its secrets there, and a variable that the project
 * sets for its Node functions, such as REDIS_URL, does not stop it.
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

describe('a server on the edge-light build', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'frontmcp-edge-light-'));
    const options = { nodeRequire: true, conditions: ['edge-light', 'browser'] };
    await bundleEntriesWithSharedChunks({ server: resolve(fixtureDir, 'edge-light-server.ts') }, outDir, options);
  }, 60_000);

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  function ask(args: string[], env: Record<string, string>): { status: number; body: string; warnings: string[] } {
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

  it.each([
    [
      'REDIS_URL, where a plugin picks its store',
      ['public', 'codecall', 'tools/list'],
      { REDIS_URL: 'redis://127.0.0.1:1' },
    ],
  ])('serves with %s', (_case, args, env) => {
    expect(ask(args, env as Record<string, string>).status).toBe(200);
  });

  it('serves with a short JWT_SECRET, where nobody signs in, and says that it is no key', () => {
    const aboutKey = (env: Record<string, string>) => {
      const { status, warnings } = ask(['public', 'remember', 'tools/list'], env);
      return [status, warnings.filter((warning) => warning.includes('JWT_SECRET is under 32 bytes')).length];
    };

    expect(aboutKey({ JWT_SECRET: 'short' })).toEqual([200, 1]);
    expect(aboutKey({ JWT_SECRET: SECRET })).toEqual([200, 0]);
  });
});
