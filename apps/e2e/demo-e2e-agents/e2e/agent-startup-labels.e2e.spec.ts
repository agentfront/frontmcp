/**
 * E2E: startup names an agent's tool by its dotted path, `<agent>.<tool>`, when it refuses metadata no plugin enforces.
 */
import { spawn } from 'node:child_process';

import { expect } from '@frontmcp/testing';

const ENTRY = 'apps/e2e/demo-e2e-agents/src/main.unenforced-agent-tool.ts';

/** Start the entry and wait for it to exit, with its output. */
function exitOf(): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['tsx', ENTRY], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'development', PORT: '0' },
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
}

describe('startup labels of an agent tool', () => {
  it("names the agent's tool as <agent>.<tool> when it refuses its approval metadata", async () => {
    const { code, text } = await exitOf();

    expect(code).not.toBe(0);
    expect(text).toContain(`Tool "refunds.issue_refund" declares 'approval'`);
  }, 60_000);
});
