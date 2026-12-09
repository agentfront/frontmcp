/**
 * E2E: a Redis session store with `security.enableSigning` needs a signing secret. Without `signingSecret` or
 * `MCP_SESSION_SECRET` it refuses to be built, whatever NODE_ENV says, so a server that builds one does not start.
 * The store is built in a fresh process, as a server's startup builds it; nothing connects to Redis.
 */
import { spawnSync } from 'node:child_process';

const SCRIPT = [
  "const { RedisSessionStore } = require('@frontmcp/auth');",
  'const security = { enableSigning: true, ...(process.env.SIGNING_SECRET ? { signingSecret: process.env.SIGNING_SECRET } : {}) };',
  "try { new RedisSessionStore({ host: '127.0.0.1', port: 1, security }); console.log('BUILT'); process.exit(0); }",
  'catch (error) { console.log(`REFUSED ${error.name}: ${error.message}`); process.exit(3); }',
].join('\n');

function buildStore(env: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv['MCP_SESSION_SECRET'];
  delete childEnv['NODE_ENV'];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[name];
    else childEnv[name] = value;
  }
  const result = spawnSync(process.execPath, ['-e', SCRIPT], { env: childEnv, encoding: 'utf8', timeout: 30000 });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('a session store with signing enabled', () => {
  it.each([
    ['NODE_ENV unset', {}],
    ['NODE_ENV=development', { NODE_ENV: 'development' }],
    ['NODE_ENV=production', { NODE_ENV: 'production' }],
  ])('is refused without a signing secret (%s)', (_case, env) => {
    const { status, output } = buildStore(env);

    expect(status).toBe(3);
    expect(output).toContain('REFUSED SessionSecretRequiredError');
    expect(output).toContain('set MCP_SESSION_SECRET or security.signingSecret');
  });

  it('is built with MCP_SESSION_SECRET', () => {
    const { status, output } = buildStore({ MCP_SESSION_SECRET: 'e2e-session-signing-secret-0123456789abcdef' });

    expect(output).toContain('BUILT');
    expect(status).toBe(0);
  });

  it('is built with security.signingSecret', () => {
    const { status, output } = buildStore({ SIGNING_SECRET: 'e2e-session-signing-secret-0123456789abcdef' });

    expect(output).toContain('BUILT');
    expect(status).toBe(0);
  });
});
