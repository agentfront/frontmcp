/**
 * E2E: what a channels server says at startup. A webhook channel without `auth`, `verify` or `public: true` refuses to
 * start, naming the channel, its path and the options; the demo server, whose webhook channels each set one, starts
 * without a word about them. A server with `auth.tenant` names each channel without an audience, whose messages that
 * name none are not sent.
 */
import { spawn } from 'node:child_process';

import { expect, test } from '@frontmcp/testing';

const FROM_ANY_SENDER = 'from any sender';
const NO_AUDIENCE = 'has no audience';

test.describe('Channels server startup', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('starts with webhook channels that check their sender or set public: true, and says nothing of them', async ({
    server,
  }) => {
    expect(server.getLogs().some((line) => line.includes(FROM_ANY_SENDER))).toBe(false);
  });

  test('says nothing about audiences on a server without auth.tenant', async ({ server }) => {
    expect(server.getLogs().some((line) => line.includes(NO_AUDIENCE))).toBe(false);
  });
});

test.describe('Channels server with auth.tenant', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/tenant.main.ts',
    project: 'demo-e2e-channels',
  });

  test('names each channel without an audience', async ({ server }) => {
    const warnings = server.getLogs().filter((line) => line.includes(NO_AUDIENCE));

    expect(warnings.some((line) => line.includes('Channel "deploy-alerts"') && line.includes('auth.tenant'))).toBe(
      true,
    );
    expect(warnings.some((line) => line.includes('Channel "chat-bridge"'))).toBe(true);
  });
});

// Started by hand: the fixture would wait for a server that never answers.
describe('A webhook channel without auth, verify or public: true', () => {
  it('refuses to start, naming the channel, its path and the options', async () => {
    const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn('npx', ['tsx', 'apps/e2e/demo-e2e-channels/src/unchecked-webhook.main.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '';
      child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`the server did not exit:\n${text}`));
      }, 45_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, text });
      });
    });

    expect(output.code).not.toBe(0);
    expect(output.text).toContain('Channel "unchecked-hook" would accept webhook requests at POST /hooks/unchecked');
    expect(output.text).toContain('source.public: true');
  }, 60_000);
});
