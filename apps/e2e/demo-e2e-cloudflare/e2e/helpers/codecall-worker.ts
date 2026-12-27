import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, readFile, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../../..');
const FRONTMCP_BIN = join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const MCP_URL = 'http://localhost/mcp';
const PROTOCOL_20260728 = '2026-07-28';

/** What a call answers: with `inputRequests`, a question that the next call answers with `inputResponses`. */
export interface ToolCallAnswer {
  tools?: Array<{ name: string }>;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  resultType?: string;
  inputRequests?: Record<string, unknown>;
  requestState?: string;
}

interface JsonRpcMessage {
  result?: ToolCallAnswer;
  error?: { code: number; message: string };
}

/** What `codecall.execute` answers. */
export interface ExecuteOutcome {
  status: string;
  result?: unknown;
  logs?: string[];
  error?: Record<string, unknown>;
}

async function readJsonRpc(response: Response): Promise<JsonRpcMessage> {
  const text = await response.text();
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = text.split('\n').find((line) => line.startsWith('data:'));
    return data ? (JSON.parse(data.slice('data:'.length).trim()) as JsonRpcMessage) : {};
  }
  return text ? (JSON.parse(text) as JsonRpcMessage) : {};
}

/**
 * The CodeCall fixture, built with `frontmcp build --target cloudflare`, bundled by
 * `wrangler deploy --dry-run` exactly as it would be deployed, and run in workerd.
 */
export class CodecallWorker {
  private requestId = 0;

  private constructor(
    private readonly miniflare: Miniflare,
    private readonly bundleDir: string,
    private readonly runtimeLog: string[],
    /** The bundle wrangler would deploy. */
    readonly bundle: string,
  ) {}

  static async start(fixtureName = 'fixture-codecall'): Promise<CodecallWorker> {
    const fixtureDir = resolve(__dirname, '..', '..', fixtureName);
    await rm(join(fixtureDir, 'dist'), { recursive: true, force: true });
    await runCmd('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: fixtureDir,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
    });

    const bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-codecall-worker-'));
    await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', bundleDir], {
      cwd: fixtureDir,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
    });
    const bundlePath = join(bundleDir, 'index.js');
    const bundle = await readFile(bundlePath);

    const runtimeLog: string[] = [];
    // Miniflare 5 takes `{ config, dev }` per Worker; its own converter maps the v4-shaped options below.
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: bundleDir,
        modules: [{ type: 'ESModule', path: bundlePath }],
        compatibilityDate: '2024-09-23',
        compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
        handleStructuredLogs: ({ message }) => runtimeLog.push(`${message}\n`),
      }),
    );
    await miniflare.ready;
    return new CodecallWorker(miniflare, bundleDir, runtimeLog, bundle);
  }

  /** What the Worker printed, for a failing test's message. */
  get log(): string {
    return this.runtimeLog.join('');
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<JsonRpcMessage> {
    const response = (await this.miniflare.dispatchFetch(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.requestId, method, params }),
    })) as unknown as Response;
    const message = await readJsonRpc(response);
    if (!message.result) throw new Error(`${method} failed: ${JSON.stringify(message.error)}\n${this.log}`);
    return message;
  }

  async listTools(): Promise<string[]> {
    const message = await this.rpc('tools/list', {});
    return (message.result?.tools ?? []).map((tool) => tool.name);
  }

  /** A `tools/call`, answered with its structured content or its text parsed as JSON. */
  async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const message = await this.rpc('tools/call', { name, arguments: args });
    if (message.result?.structuredContent) return message.result.structuredContent as T;
    const text = message.result?.content?.find((part) => part.type === 'text')?.text ?? '';
    return JSON.parse(text) as T;
  }

  /**
   * A protocol 2026-07-28 `tools/call` from a client that can be asked, answered as it is. `retry` answers the question
   * of the call before.
   */
  async callToolAsking(
    name: string,
    args: Record<string, unknown> = {},
    retry: Record<string, unknown> = {},
  ): Promise<ToolCallAnswer> {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728,
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    };
    const headers = { 'mcp-protocol-version': PROTOCOL_20260728, 'mcp-method': 'tools/call', 'mcp-name': name };
    const message = await this.rpc('tools/call', { name, arguments: args, ...retry, _meta }, headers);
    return message.result as ToolCallAnswer;
  }

  execute(script: string): Promise<ExecuteOutcome> {
    return this.callTool<ExecuteOutcome>('codecall.execute', { script });
  }

  async stop(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.bundleDir, { recursive: true, force: true });
  }
}
