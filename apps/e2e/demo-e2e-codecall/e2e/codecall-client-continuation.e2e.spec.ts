/**
 * #1752 over HTTP, against two real servers that share their CodeCall runs through one SQLite file: a run a tool's
 * request to the client stops is kept paused, and the client's retry continues it on either server without running
 * the calls that completed again.
 *   - protocol 2026-07-28: `input_required`, and the retry with the answers (in a `codecall.execute` run and in a
 *     resumed one), on the server that asked or the other one; two retries at once continue it once; a tool that runs
 *     two scripts in one request gets each its own continuation, and a script that already ended after a write is
 *     refused on the retry; corrected arguments too large for the paused run are refused; `codecall.cancel` removes
 *     the run's request link, and the retry and a resume then answer `RUN_CANCELLED`;
 *   - protocol 2025-11-25: a tool's question is asked inline, in a run and in a resumed run; a credential stop is
 *     continued by the same request once the user connected.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.codecall-e2e.test';
const SERVER = 'npx tsx apps/e2e/demo-e2e-codecall/src/main-continue.ts';

interface RunAnswer {
  status: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string } };
}

interface WireAnswer {
  result?: {
    resultType?: string;
    inputRequests?: Record<string, unknown>;
    requestState?: string;
    structuredContent?: RunAnswer & { activities?: Array<{ description: string }>; read?: unknown; deploy?: unknown };
    isError?: boolean;
    _meta?: { code?: string };
  };
  error?: { message: string; data?: { code?: string } };
}

type Retry = { inputResponses: Record<string, unknown>; requestState?: string };

/** One 2026-07-28 `tools/call`, signed in with `token`, from a client that declares form elicitation. */
async function call(
  server: TestServer,
  token: string,
  name: string,
  args: Record<string, unknown>,
  retry?: Retry,
): Promise<WireAnswer> {
  const response = await fetch(server.info.baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        ...retry,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'codecall-continuation-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text) as WireAnswer;
}

/** The retry of `asked` that accepts each of its questions with `{ ok: true }`. */
function accepting(asked: WireAnswer): Retry {
  const keys = Object.keys(asked.result?.inputRequests ?? {});
  return {
    inputResponses: Object.fromEntries(keys.map((key) => [key, { action: 'accept', content: { ok: true } }])),
    requestState: asked.result?.requestState,
  };
}

const codeOf = (answer: WireAnswer) => answer.result?._meta?.code ?? answer.error?.data?.code;

/** A script that logs `marker` for user-4, then asks the user to confirm a deploy. */
const logThenConfirm = (marker: string) =>
  `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker}' });\n` +
  `return await callTool('deploys-confirm', {});`;

describe('CodeCall runs a client signal stopped, continued by the retry E2E', () => {
  let first: TestServer;
  let second: TestServer;
  let dir: string;
  let token: string;
  let signIn: (subject: string) => Promise<string>;

  /** How many activities of user-4 on `server` carry `marker`. */
  async function logged(server: TestServer, marker: string): Promise<number> {
    const listed = await call(server, token, 'codecall.invoke', {
      tool: 'activities-list',
      input: { userId: 'user-4' },
    });
    return (listed.result?.structuredContent?.activities ?? []).filter(({ description }) =>
      description.startsWith(marker),
    ).length;
  }

  /** How many request links to paused runs the servers' shared store holds. */
  function storedLinks(): number {
    const db = new DatabaseSync(join(dir, 'runs.sqlite'), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS links FROM kv WHERE key LIKE '%:links:%' AND (expires_at IS NULL OR expires_at > ?)",
        )
        .get(Date.now()) as { links: number };
      return row.links;
    } finally {
      db.close();
    }
  }

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (subject) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(ISSUER)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('30m')
        .sign(privateKey);
    token = await signIn('ada');
    dir = mkdtempSync(join(tmpdir(), 'codecall-continuation-e2e-'));
    const env = {
      CODECALL_E2E_ISSUER: ISSUER,
      CODECALL_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
      CODECALL_E2E_RUNS_SQLITE: join(dir, 'runs.sqlite'),
      MCP_CODECALL_SECRET: 'codecall-continuation-e2e-store',
      VAULT_SECRET: 'codecall-continuation-e2e-request-state',
    };
    first = await TestServer.start({ command: SERVER, project: 'demo-e2e-codecall', env, startupTimeout: 60000 });
    second = await TestServer.start({ command: SERVER, project: 'demo-e2e-codecall', env, startupTimeout: 60000 });
  }, 150000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  describe('protocol 2026-07-28', () => {
    it('asks under the run, and the retry with the answer runs the write before the question once', async () => {
      const marker = `continue-e2e-${Date.now()}`;
      const script = logThenConfirm(marker);

      const asked = await call(first, token, 'codecall.execute', { script });

      expect(asked.result?.resultType).toBe('input_required');
      expect(Object.keys(asked.result?.inputRequests ?? {})).toEqual([
        expect.stringMatching(/^codecall\/[0-9a-f-]{36}\/2\/elicitation-1$/),
      ]);
      const answered = await call(first, token, 'codecall.execute', { script }, accepting(asked));

      expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
      expect(await logged(first, marker)).toBe(1);
    });

    it('continues a resumed run that asks when the retry of codecall.resume answers', async () => {
      const marker = `resumed-e2e-${Date.now()}`;
      const script =
        `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker} first' });\n` +
        `await callTool('activities-log', { userId: 'user-4', type: 'memo', description: '${marker} second' });\n` +
        `return await callTool('deploys-confirm', {});`;
      const paused = (await call(first, token, 'codecall.execute', { script })).result?.structuredContent;
      expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 2, tool: 'activities-log' } } });
      const resume = {
        runId: paused?.runId,
        arguments: { userId: 'user-4', type: 'note', description: `${marker} second` },
      };

      const asked = await call(first, token, 'codecall.resume', resume);
      expect(asked.result?.resultType).toBe('input_required');
      const answered = await call(first, token, 'codecall.resume', resume, accepting(asked));

      expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
      expect(await logged(first, marker)).toBe(2);
    });

    it('continues the run on another server sharing the store, which replays the write without running it', async () => {
      const marker = `instance-e2e-${Date.now()}`;
      const script = logThenConfirm(marker);
      const asked = await call(first, token, 'codecall.execute', { script });

      const answered = await call(second, token, 'codecall.execute', { script }, accepting(asked));

      expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
      expect(await logged(first, marker)).toBe(1);
      expect(await logged(second, marker)).toBe(0);
    });

    it('continues the run once for two retries sent at once to both servers, and refuses the other', async () => {
      const marker = `concurrent-e2e-${Date.now()}`;
      const script = logThenConfirm(marker);
      const asked = await call(first, token, 'codecall.execute', { script });
      const retry = accepting(asked);

      const answers = await Promise.all([
        call(first, token, 'codecall.execute', { script }, retry),
        call(second, token, 'codecall.execute', { script }, retry),
      ]);

      expect(answers.filter((answer) => answer.result?.structuredContent?.status === 'ok')).toHaveLength(1);
      expect(answers.filter((answer) => codeOf(answer) === 'RUN_NOT_PAUSED')).toHaveLength(1);
      expect((await logged(first, marker)) + (await logged(second, marker))).toBe(1);
    });

    it('gives each of two codecall.execute calls in one request only its own continuation', async () => {
      const marker = `checked-e2e-${Date.now()}`;
      const asked = await call(first, token, 'deploys-checked', { marker });
      expect(asked.result?.resultType).toBe('input_required');

      const answered = await call(first, token, 'deploys-checked', { marker }, accepting(asked));

      expect(answered.result?.structuredContent).toMatchObject({
        read: { status: 'ok' },
        deploy: { status: 'ok', result: { confirmed: true } },
      });
      expect(await logged(first, marker)).toBe(1);
    });

    it('refuses, on the retry, a codecall.execute of the request whose run already ended after a write', async () => {
      const marker = `ended-e2e-${Date.now()}`;
      const asked = await call(first, token, 'deploys-logged', { marker });
      expect(asked.result?.resultType).toBe('input_required');

      const answered = await call(first, token, 'deploys-logged', { marker }, accepting(asked));

      expect(JSON.stringify(answered)).toContain('already answered in an earlier round of this request');
      expect(await logged(first, marker)).toBe(1);
    });

    it('refuses corrected arguments too large for the paused run, and keeps it paused for a resume that fits', async () => {
      const marker = `oversized-e2e-${Date.now()}`;
      const script =
        `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker} first' });\n` +
        `await callTool('activities-log', { userId: 'user-4', type: 'memo', description: '${marker} second' });\n` +
        "return 'logged';";
      const paused = (await call(first, token, 'codecall.execute', { script })).result?.structuredContent;
      expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 2, tool: 'activities-log' } } });
      const correct = (description: string) => ({
        runId: paused?.runId,
        arguments: { userId: 'user-4', type: 'note', description },
      });

      const refused = await call(first, token, 'codecall.resume', correct(`${marker} ${'x'.repeat(300 * 1024)}`));

      expect(codeOf(refused)).toBe('RUN_CORRECTION_TOO_LARGE');
      const status = await call(first, token, 'codecall.status', { runId: paused?.runId });
      expect(status.result?.structuredContent).toMatchObject({ status: 'paused' });
      const resumed = await call(first, token, 'codecall.resume', correct(`${marker} second`));
      expect(resumed.result?.structuredContent).toMatchObject({ status: 'ok', result: 'logged' });
      expect(await logged(first, marker)).toBe(2);
    });

    it('removes the request link on cancel, and answers RUN_CANCELLED to the retry and to a resume on either server', async () => {
      const marker = `cancelled-e2e-${Date.now()}`;
      const asked = await call(first, token, 'codecall.execute', { script: logThenConfirm(marker) });
      const runId = Object.keys(asked.result?.inputRequests ?? {})[0].split('/')[1];
      const linksBefore = storedLinks();

      const cancelled = await call(first, token, 'codecall.cancel', { runId });
      const linksAfter = storedLinks();
      const retried = await call(
        second,
        token,
        'codecall.execute',
        { script: logThenConfirm(marker) },
        accepting(asked),
      );
      const resumed = await call(second, token, 'codecall.resume', { runId });

      expect(cancelled.result?.structuredContent).toMatchObject({ runId, status: 'cancelled' });
      expect(linksAfter).toBe(linksBefore - 1);
      expect([codeOf(retried), codeOf(resumed)]).toEqual(['RUN_CANCELLED', 'RUN_CANCELLED']);
      expect(await logged(first, marker)).toBe(1);
    });

    it("refuses another caller's retry, and keeps the run paused for its owner", async () => {
      const marker = `stranger-e2e-${Date.now()}`;
      const asked = await call(first, token, 'codecall.execute', { script: logThenConfirm(marker) });
      const [key] = Object.keys(asked.result?.inputRequests ?? {});
      const runId = key.split('/')[1];

      const stranger = await call(second, await signIn('bob'), 'codecall.resume', { runId }, accepting(asked));

      expect(codeOf(stranger)).toBe('RUN_NOT_FOUND');
      const status = await call(second, token, 'codecall.status', { runId });
      expect(status.result?.structuredContent).toMatchObject({ status: 'paused' });
    });
  });

  describe('protocol 2025-11-25', () => {
    let client: McpTestClient;

    beforeAll(async () => {
      client = await McpTestClient.create({
        baseUrl: first.info.baseUrl,
        transport: 'streamable-http',
        auth: { token },
        protocolVersion: '2025-11-25',
      }).buildAndConnect();
      client.onElicitation(async () => ({ action: 'accept', content: { ok: true } }));
    });

    afterAll(async () => {
      await client?.disconnect();
    });

    it("answers a tool's question inline, in a run and in a resumed run, without running a call twice", async () => {
      const marker = `inline-e2e-${Date.now()}`;
      const inRun = await client.tools.call('codecall.execute', { script: logThenConfirm(`${marker} run`) });
      expect(inRun.json<RunAnswer>()).toMatchObject({ status: 'ok', result: { confirmed: true } });

      const script =
        `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker} first' });\n` +
        `await callTool('activities-log', { userId: 'user-4', type: 'memo', description: '${marker} second' });\n` +
        `return await callTool('deploys-confirm', {});`;
      const paused = (await client.tools.call('codecall.execute', { script })).json<RunAnswer>();
      expect(paused).toMatchObject({ paused: { call: { position: 2 } } });
      const resumed = await client.tools.call('codecall.resume', {
        runId: paused.runId,
        arguments: { userId: 'user-4', type: 'note', description: `${marker} second` },
      });

      expect(resumed.json<RunAnswer>()).toMatchObject({ status: 'ok', result: { confirmed: true } });
      expect(await logged(first, marker)).toBe(3);
    });

    it('continues a run a credential stopped when the same request comes again, once the user connected', async () => {
      const marker = `credential-e2e-${Date.now()}`;
      const script =
        `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker}' });\n` +
        `return await callTool('github-deploy', {});`;

      expect(await client.tools.call('codecall.execute', { script })).toBeError('TOOL_CREDENTIALS_REQUIRED');
      await client.tools.call('codecall.invoke', { tool: 'github-connect', input: {} });
      const continued = await client.tools.call('codecall.execute', { script });

      expect(continued.json<RunAnswer>()).toMatchObject({ status: 'ok', result: { deployed: true } });
      expect(await logged(first, marker)).toBe(1);
    });
  });
});
