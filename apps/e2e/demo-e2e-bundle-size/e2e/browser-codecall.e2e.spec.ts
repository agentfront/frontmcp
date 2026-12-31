/**
 * CodeCall's default `node-vm` runtime in a page (#1707). A browser bundler resolves the `browser` variant of
 * `#node-vm-enclave`, which imports `@enclave-vm/core/browser` with a literal specifier: the page bundle carries
 * Enclave's browser entry and neither the Node barrel nor `node:vm`, and its scripts run in Enclave's interpreter,
 * tool calls, host functions and the tool-call sequence refusals included. The bundle runs from a temporary folder with
 * no node_modules, so only what it carries can run. A Worker bundle (`workerd`) keeps the Node variant and leaves the
 * browser entry out.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-codecall`.
 */
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { mkdtemp, readFile, rm } from '@frontmcp/utils';

import {
  bundleAsWorker,
  bundleEntriesWithSharedChunks,
  bundleForBrowser,
  DEFAULT_CONFIG_MODULES,
  fixtureDir,
  importChain,
  inputSizes,
  leakedFeatures,
} from './helpers/browser-bundle';

const run = promisify(execFile);
const fixture = resolve(fixtureDir, 'codecall-node-vm.ts');
const SEQUENCE_REFUSAL =
  'Suspicious pattern detected: List/query followed by send/export (potential exfiltration) [EXFIL_LIST_SEND]';

interface Outcome {
  result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
  error?: { name: string; code?: string; message: string };
}

describe("CodeCall's node-vm runtime in the browser build", () => {
  let outDir: string;
  let bundle: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'frontmcp-browser-codecall-'));
    await bundleEntriesWithSharedChunks({ codecall: fixture }, outDir, { nodeRequire: true });
    bundle = join(outDir, 'codecall.mjs');
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  async function execute(script: string, options: Record<string, unknown> = {}): Promise<Outcome> {
    const { stdout } = await run(
      process.execPath,
      [resolve(__dirname, 'helpers/run-codecall-script.mjs'), bundle, script, JSON.stringify(options)],
      { encoding: 'utf8', timeout: 60_000 },
    );
    return JSON.parse(stdout) as Outcome;
  }

  it('runs a script that calls a tool and getTool, on the default runtime', async () => {
    const outcome = await execute(
      "const user = await callTool('users.get', { id: 7 }); return { user, tool: getTool('users.get').name };",
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.isError).not.toBe(true);
    expect(outcome.result?.structuredContent).toMatchObject({
      status: 'ok',
      result: { user: { id: 7, name: 'user-7' }, tool: 'users.get' },
    });
  });

  it("runs an explicit vm.runtime: 'node-vm'", async () => {
    const outcome = await execute("return (await callTool('users.get', { id: 1 })).name;", {
      vm: { runtime: 'node-vm' },
    });
    expect(outcome.result?.structuredContent).toMatchObject({ status: 'ok', result: 'user-1' });
  });

  it('calls a function given to Array.from, as on Node', async () => {
    const outcome = await execute('return Array.from({ length: 3 }, (_, index) => index * 2);');

    expect(outcome.result?.structuredContent).toMatchObject({ status: 'ok', result: [0, 2, 4] });
  });

  it("names a script's mistake as Node does", async () => {
    const outcome = await execute("const user = await callTool('users.get', { id: 1 }); return user.manager.name;");

    expect(outcome.result?.structuredContent).toMatchObject({
      status: 'runtime_error',
      error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'name')" },
    });
  });

  it('gives a tool that answers after the timeout its grace period, as on Node', async () => {
    const outcome = await execute("return await callTool('reports.build', {});", { vm: { timeoutMs: 600 } });

    expect(outcome.result?.structuredContent).toMatchObject({ status: 'ok', result: { rows: 3 } });
  });

  it('stops a script past the rapid-enumeration threshold', async () => {
    const outcome = await execute("for (const id of [0, 1, 2, 3, 4]) { await callTool('users.get', { id }); }", {
      vm: { rapidEnumerationThreshold: 3 },
    });

    expect(outcome.result?.structuredContent).toMatchObject({
      status: 'runtime_error',
      error: {
        message: expect.stringMatching(
          /\[RAPID_ENUMERATION\]: more than 3 calls to "users\.get" .*rapidEnumerationThreshold/,
        ),
      },
    });
    expect(outcome.result?.structuredContent?.['trace']).toHaveLength(3);
  });

  it('stops a script that lists and then sends, as on Node', async () => {
    const outcome = await execute(
      "const user = await callTool('users.get', { id: 1 }); await callTool('messages.send', { to: user.name }); return 'sent';",
    );

    expect(outcome.result?.structuredContent).toMatchObject({
      status: 'runtime_error',
      error: { message: SEQUENCE_REFUSAL },
    });
    expect(outcome.result?.structuredContent?.['trace']).toHaveLength(1);
  });

  it("bundles Enclave's browser entry, without the Node barrel or node:vm", async () => {
    const page = await bundleForBrowser(fixture, DEFAULT_CONFIG_MODULES);
    process.stdout.write(`create() + CodeCallPlugin + two tools: ${page.bytes.toLocaleString('en-US')} bytes\n`);
    const inputs = inputSizes(page.metafile).map(([input]) => input);

    expect(inputs).toContainEqual(expect.stringMatching(/node_modules\/@enclave-vm\/core\/esm\/browser\.mjs$/));
    const leaks = leakedFeatures(page.metafile, {
      'Enclave Node barrel': /node_modules\/@enclave-vm\/core\/(index\.js|esm\/index\.mjs)$/,
      'node:vm': /^node:vm$|(^|\/)vm$/,
      'codecall Node entry': /plugin-codecall\/dist\/(esm\/)?services\/runtime\/node-vm-enclave\.m?js$/,
    });
    const chains = [...leaks.values()].map(([input]) => importChain(page.metafile, page.entryInput, input));
    expect(chains).toEqual([]);
  });

  it("leaves Enclave's browser entry out of a Worker bundle", async () => {
    const worker = join(outDir, 'worker.mjs');
    await bundleAsWorker(fixture, worker);
    const code = await readFile(worker, 'utf8');

    expect(code).toContain('services/runtime/node-vm-enclave');
    expect(code).not.toContain('The browser entry of @enclave-vm/core has no node:vm sandbox');
  });
});
