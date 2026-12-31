/**
 * E2E: a server built with `frontmcp build --target vercel` hands its background tasks to Vercel's `waitUntil`, so they
 * go on after the answer. The function runs in a stand-in for Vercel's launcher, which offers each request what
 * `@vercel/functions` reads.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as path from 'node:path';

import { mkdir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { runFrontmcpCliAsync } from './helpers/exec-cli';

// The scratch project lives inside this app so `node_modules` resolves upward to the repo root.
const SCRATCH_ROOT = path.resolve(__dirname, '..');
const TIMEOUT = 180_000;
const ACCESS_KEY = 'a-key-of-this-test-only-0001';

const SERVER = `import 'reflect-metadata';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'count', inputSchema: { to: z.number() }, execution: { taskSupport: 'optional' } })
class CountTool extends ToolContext {
  async execute({ to }: { to: number }) {
    for (let step = 0; step < to; step++) await new Promise((resolve) => setTimeout(resolve, 100));
    return { counted: to };
  }
}

@App({ id: 'counter', name: 'Counter', tools: [CountTool] })
class CounterApp {}

@FrontMcp({
  info: { name: 'counter', version: '1.0.0' },
  apps: [CounterApp],
  auth: { mode: 'static', tokens: ['${ACCESS_KEY}'] },
  tasks: { enabled: true, defaultPollIntervalMs: 100 },
  storage: { memory: 'acknowledged' },
})
export default class CounterServer {}
`;

/** Runs the function as Vercel does, and tells at `/waiting` how much of its work has not ended. */
const LAUNCHER = `const { AsyncLocalStorage } = require('node:async_hooks');
const { createServer } = require('node:http');
const handler = require('./.vercel/output/functions/index.func/handler.cjs');

const running = new AsyncLocalStorage();
globalThis[Symbol.for('@vercel/request-context')] = { get: () => running.getStore() };
let waiting = 0;
const waitUntil = (work) => {
  waiting++;
  void work.finally(() => waiting--);
};
const server = createServer((request, response) => {
  if (request.url === '/waiting') return void response.end(String(waiting));
  running.run({ waitUntil }, () => handler(request, response));
});
server.listen(0, '127.0.0.1', () => console.log('listening on ' + server.address().port));
`;

describe('build --target vercel and background work', () => {
  let projectDir: string;
  let launcher: ChildProcess;
  let origin: string;

  beforeAll(async () => {
    projectDir = await mkdtemp(path.join(SCRATCH_ROOT, '.scratch-vercel-background-'));
    await mkdir(path.join(projectDir, 'src'), { recursive: true });
    await writeFile(path.join(projectDir, 'src', 'main.ts'), SERVER);
    await writeFile(path.join(projectDir, 'launcher.cjs'), LAUNCHER);
    await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'counter', version: '1.0.0' }));
    await writeFile(
      path.join(projectDir, 'frontmcp.config.js'),
      `module.exports = { name: 'counter', version: '1.0.0', entry: './src/main.ts', deployments: [{ target: 'vercel' }] };\n`,
    );
    const built = await runFrontmcpCliAsync(['build', '--target', 'vercel'], projectDir, TIMEOUT);
    if (built.exitCode !== 0) throw new Error(`${built.stdout}\n${built.stderr}`);

    launcher = spawn(process.execPath, ['launcher.cjs'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'inherit'] });
    origin = await new Promise<string>((resolve, reject) => {
      launcher.stdout?.on('data', (chunk) => {
        const port = /listening on (\d+)/.exec(String(chunk))?.[1];
        if (port) resolve(`http://127.0.0.1:${port}`);
      });
      launcher.once('exit', (code) => reject(new Error(`the launcher ended with code ${code}`)));
    });
  }, TIMEOUT);

  afterAll(async () => {
    if (launcher && launcher.exitCode === null) {
      launcher.kill();
      await once(launcher, 'exit');
    }
    await rm(projectDir, { recursive: true, force: true });
  });

  async function send(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`${origin}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${ACCESS_KEY}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof (params['name'] ?? params['taskId']) === 'string' && {
          'mcp-name': String(params['name'] ?? params['taskId']),
        }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'vercel-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
          },
        },
      }),
    });
    const text = await response.text();
    const message = JSON.parse(text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '{}'));
    if (!message.result) throw new Error(text);
    return message.result;
  }

  const waiting = async () => Number(await (await fetch(`${origin}/waiting`)).text());

  it(
    'hands a task to Vercel, which keeps the function for it until it is done',
    async () => {
      const started = await send('tools/call', { name: 'count', arguments: { to: 10 } });
      const taskId = started['taskId'];

      expect(started).toMatchObject({ resultType: 'task', status: 'working' });
      expect(await waiting()).toBeGreaterThan(0);

      let task: Record<string, unknown> = started;
      while (task['status'] === 'working') {
        await new Promise((resolve) => setTimeout(resolve, 100));
        task = await send('tasks/get', { taskId });
      }
      expect(task).toMatchObject({ status: 'completed', result: { structuredContent: { counted: 10 } } });
      expect(await waiting()).toBe(0);
    },
    TIMEOUT,
  );
});
