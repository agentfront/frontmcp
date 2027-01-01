import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { encryptJson, isCanonicalSessionId } from '@frontmcp/auth';
import { getMachineId, randomUUID } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { TransportService } from '../transport.registry';

/**
 * A session id (`iv.tag.ct`, each part base64url) is accepted only as the server spelled it.
 *
 * Base64url decoders ignore the bits of a part's last character that fall past its last byte, so
 * other spellings of an id decode to the same bytes. The server treats each of them as an unknown
 * id, on every path that reads a session id: requests and DELETE on Streamable HTTP, the legacy
 * HTTP+SSE message endpoint, signed-in servers, and the web-fetch handler (`createFetchHandler`). A DELETE answers 204 only when it ended the
 * caller's session; one naming another spelling, or a session already ended, gets the 404 an
 * unknown id gets, and the session itself keeps answering.
 *
 * Determinism: the tag part is always 22 characters (16 bytes), so its last character always has
 * 4 unused bits and every id has 15 other spellings of the tag. For the ciphertext part, sessions
 * are opened on ids minted here (as the server mints a public session, padded) whose ciphertext
 * part is 2 and 3 characters past a multiple of 4, so it has other spellings too. No test depends on
 * which ids the server happens to issue.
 */

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const REVISION = '2025-06-18';
const UNKNOWN_ID = 'made-up-session-id';

/** The other spellings of part `index` of `sessionId`, differing only in its last character. */
function aliasesOf(sessionId: string, index: number): string[] {
  const parts = sessionId.split('.');
  const part = parts[index];
  const bytes = Buffer.from(part, 'base64url');
  return [...ALPHABET]
    .map((c) => `${part.slice(0, -1)}${c}`)
    .filter((alias) => alias !== part && Buffer.from(alias, 'base64url').equals(bytes))
    .map((alias) => parts.map((p, i) => (i === index ? alias : p)).join('.'));
}

/** A public session id, minted as `session:verify` mints one, whose ciphertext part is `mod` past a multiple of 4. */
function publicSessionIdWithCiphertextLengthMod(mod: number): string {
  for (let pad = 0; pad < 8; pad++) {
    const id = encryptJson({
      uuid: randomUUID(),
      nodeId: getMachineId(),
      authSig: 'public',
      iat: Math.floor(Date.now() / 1000),
      isPublic: true,
      authMode: 'public',
      pad: 'x'.repeat(pad),
    });
    if (id.split('.')[2].length % 4 === mod) return id;
  }
  throw new Error(`no payload gave a ciphertext part of length ${mod} mod 4`);
}

interface Listening {
  origin: string;
  close(): Promise<void>;
}

/** The first server a run starts builds the SDK cold under coverage, which can take several seconds. */
const SERVER_START_TIMEOUT_MS = 30_000;

async function listen(config: FrontMcpConfigInput): Promise<Listening> {
  const handler = (await FrontMcpInstance.createHandler({
    logging: { level: LogLevel.Off },
    ...config,
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A session the server does not hold, as the error contract answers it (#1704). */
const NOT_FOUND = '-32600 SESSION_NOT_FOUND: Session not found';

interface Answer {
  status: number;
  body: string;
}

/** The status and what a client reads of the body: a JSON-RPC refusal's code, `data.code` and message, else the text. */
async function answerOf(response: Response): Promise<Answer> {
  const text = await response.text();
  try {
    const { error } = JSON.parse(text) as { error?: { code: number; message: string; data?: { code?: string } } };
    if (error) return { status: response.status, body: `${error.code} ${error.data?.code}: ${error.message}` };
  } catch {
    // not JSON
  }
  return { status: response.status, body: text };
}

function deleteSession(origin: string, sessionId: string, headers: Record<string, string> = {}): Promise<Answer> {
  return fetch(`${origin}/`, {
    method: 'DELETE',
    headers: { 'mcp-session-id': sessionId, 'mcp-protocol-version': REVISION, ...headers },
  }).then(answerOf);
}

function post(origin: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return fetch(`${origin}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': REVISION,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

let nextId = 1;

/** Send `method` with the session id given, and return the HTTP status. */
async function statusOf(
  origin: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<number> {
  const response = await post(
    origin,
    { jsonrpc: '2.0', id: nextId++, method, params },
    { 'mcp-session-id': sessionId, ...headers },
  );
  await response.text();
  return response.status;
}

/** Open a Streamable HTTP session; with `sessionId`, with an `initialize` that names that id. */
async function openSession(origin: string, headers: Record<string, string> = {}, sessionId?: string): Promise<string> {
  const initialize = await post(
    origin,
    {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: { protocolVersion: REVISION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
    },
    { ...headers, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
  );
  await initialize.text();
  const issued = initialize.headers.get('mcp-session-id');
  if (initialize.status !== 200 || !issued) throw new Error(`initialize opened no session (${initialize.status})`);
  const initialized = await post(
    origin,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { ...headers, 'mcp-session-id': issued },
  );
  await initialized.text();
  return issued;
}

/** Open a session on an id minted here, which the server is told is open: an `initialize` goes on with an open session. */
function openMintedSession(origin: string, minted: string): Promise<string> {
  jest.spyOn(TransportService.prototype, 'isSessionOpen').mockResolvedValueOnce(true);
  return openSession(origin, {}, minted);
}

afterEach(() => jest.restoreAllMocks());

const answers = async (origin: string, sessionId: string, headers: Record<string, string> = {}) =>
  (await statusOf(origin, sessionId, 'tools/list', {}, headers)) === 200;

describe('session ids are accepted only as the server spelled them', () => {
  describe('Streamable HTTP, public server', () => {
    let server: Listening;
    let unknownIdDelete: Answer;

    beforeAll(async () => {
      server = await listen({ info: { name: 'canonical-public', version: '1.0.0' }, apps: [DeskApp] });
      unknownIdDelete = await deleteSession(server.origin, UNKNOWN_ID);
    }, SERVER_START_TIMEOUT_MS);

    afterAll(() => server.close());

    it('answers a DELETE of an unknown id 404 Session not found', () => {
      expect(unknownIdDelete).toEqual({ status: 404, body: NOT_FOUND });
    });

    it('issues ids that are all spelled canonically (50 sessions)', async () => {
      const ids = await Promise.all(Array.from({ length: 50 }, () => openSession(server.origin)));

      for (const id of ids) {
        expect(isCanonicalSessionId(id)).toBe(true);
        for (const part of id.split('.')) expect(Buffer.from(part, 'base64url').toString('base64url')).toBe(part);
      }
      expect(new Set(ids).size).toBe(50);
    });

    it('answers a DELETE of each other spelling of the tag as an unknown id, and the session keeps answering', async () => {
      const sessionId = await openSession(server.origin);
      const aliases = aliasesOf(sessionId, 1);
      expect(aliases).toHaveLength(15);

      for (const alias of aliases) {
        expect(await deleteSession(server.origin, alias)).toEqual(unknownIdDelete);
      }
      expect(await answers(server.origin, sessionId)).toBe(true);
    });

    it.each([2, 3])(
      'answers a DELETE of each other spelling of a ciphertext part %i past a multiple of 4 as an unknown id',
      async (mod) => {
        const minted = publicSessionIdWithCiphertextLengthMod(mod);
        const sessionId = await openMintedSession(server.origin, minted);
        expect(sessionId).toBe(minted);
        const aliases = aliasesOf(sessionId, 2);
        expect(aliases).toHaveLength(mod === 2 ? 15 : 3);

        for (const alias of aliases) {
          expect(await deleteSession(server.origin, alias)).toEqual(unknownIdDelete);
        }
        expect(await answers(server.origin, sessionId)).toBe(true);
      },
    );

    it('refuses requests with another spelling of the id with 404', async () => {
      const sessionId = await openMintedSession(server.origin, publicSessionIdWithCiphertextLengthMod(2));
      const aliases = [...aliasesOf(sessionId, 1), ...aliasesOf(sessionId, 2)];

      for (const alias of aliases) {
        expect(await statusOf(server.origin, alias, 'tools/list')).toBe(404);
        expect(await statusOf(server.origin, alias, 'tools/call', { name: 'ping', arguments: {} })).toBe(404);
      }
      expect(await statusOf(server.origin, sessionId, 'tools/call', { name: 'ping', arguments: {} })).toBe(200);
    });

    it('refuses another spelling of an ended session, for requests and DELETE alike', async () => {
      const sessionId = await openMintedSession(server.origin, publicSessionIdWithCiphertextLengthMod(3));
      expect((await deleteSession(server.origin, sessionId)).status).toBe(204);

      for (const alias of [...aliasesOf(sessionId, 1), ...aliasesOf(sessionId, 2)]) {
        expect(await statusOf(server.origin, alias, 'tools/list')).toBe(404);
        expect(await deleteSession(server.origin, alias)).toEqual(unknownIdDelete);
      }
    });

    it('ends the session on a DELETE of its id (204), and refuses the id afterwards (404)', async () => {
      const sessionId = await openSession(server.origin);

      expect(await deleteSession(server.origin, sessionId)).toEqual({ status: 204, body: '' });
      expect(await statusOf(server.origin, sessionId, 'tools/list')).toBe(404);
    });

    it('answers a second DELETE of an ended session as an unknown id', async () => {
      const sessionId = await openSession(server.origin);

      expect((await deleteSession(server.origin, sessionId)).status).toBe(204);
      expect(await deleteSession(server.origin, sessionId)).toEqual(unknownIdDelete);
      expect(await deleteSession(server.origin, sessionId)).toEqual(unknownIdDelete);
    });

    it('opens a new session for an initialize that names an ended id, and ends that one with a DELETE', async () => {
      const sessionId = await openSession(server.origin);
      expect((await deleteSession(server.origin, sessionId)).status).toBe(204);

      const reopened = await openSession(server.origin, {}, sessionId);
      expect(reopened).not.toBe(sessionId);
      expect(await answers(server.origin, reopened)).toBe(true);
      expect(await answers(server.origin, sessionId)).toBe(false);
      expect((await deleteSession(server.origin, reopened)).status).toBe(204);
    });

    it('never ends a session through another spelling of its id, across 30 sessions', async () => {
      const ids = await Promise.all(Array.from({ length: 30 }, () => openSession(server.origin)));

      for (const sessionId of ids) {
        const aliases = [...aliasesOf(sessionId, 1), ...aliasesOf(sessionId, 2)];
        // The tag alone guarantees aliases for every id
        expect(aliases.length).toBeGreaterThanOrEqual(15);
        const last = sessionId.slice(-1);
        aliases.push(`${sessionId.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`);

        for (const alias of aliases) {
          const answer = await deleteSession(server.origin, alias);
          expect(answer).toEqual(unknownIdDelete);
        }
        expect(await answers(server.origin, sessionId)).toBe(true);
      }
    });
  });

  describe('Streamable HTTP, signed-in server', () => {
    let server: Listening;
    let issuer: TestJwtIssuer;
    const bearer = async (subject: string) => ({ authorization: `Bearer ${await issuer.sign({}, subject)}` });

    beforeAll(async () => {
      issuer = await createTestJwtIssuer();
      server = await listen({
        info: { name: 'canonical-signed-in', version: '1.0.0' },
        apps: [DeskApp],
        auth: {
          mode: 'transparent',
          provider: issuer.issuer,
          providerConfig: { jwks: issuer.jwks },
          requireAudience: false,
        },
      } as FrontMcpConfigInput);
    }, SERVER_START_TIMEOUT_MS);

    afterAll(() => server.close());

    it('answers DELETE of another spelling as an unknown id, ends the session on its own id, and refuses it twice', async () => {
      const headers = await bearer('ada');
      const sessionId = await openSession(server.origin, headers);
      const unknown = await deleteSession(server.origin, UNKNOWN_ID, headers);
      expect(unknown).toEqual({ status: 404, body: NOT_FOUND });

      for (const alias of aliasesOf(sessionId, 1)) {
        expect(await deleteSession(server.origin, alias, headers)).toEqual(unknown);
        expect(await statusOf(server.origin, alias, 'tools/list', {}, headers)).toBe(404);
      }
      expect(await answers(server.origin, sessionId, headers)).toBe(true);

      expect((await deleteSession(server.origin, sessionId, headers)).status).toBe(204);
      expect(await statusOf(server.origin, sessionId, 'tools/list', {}, headers)).toBe(404);
      expect(await deleteSession(server.origin, sessionId, headers)).toEqual(unknown);
      for (const alias of aliasesOf(sessionId, 1)) {
        expect(await deleteSession(server.origin, alias, headers)).toEqual(unknown);
      }
    });
  });

  describe('web-fetch handler (stateless)', () => {
    let server: TestFetchServer;

    beforeAll(async () => {
      server = await createTestFetchServer({ info: { name: 'canonical-fetch', version: '1.0.0' }, apps: [DeskApp] });
    }, SERVER_START_TIMEOUT_MS);

    const del = (sessionId: string) =>
      server
        .handler(
          new Request('http://localhost/', {
            method: 'DELETE',
            headers: { 'mcp-session-id': sessionId, 'mcp-protocol-version': REVISION },
          }),
        )
        .then(answerOf);

    it('answers a DELETE of any id as an unknown one, in every spelling: it issues none', async () => {
      const unknown = await del(UNKNOWN_ID);
      expect(unknown).toEqual({ status: 404, body: NOT_FOUND });

      for (const mod of [2, 3]) {
        const sessionId = publicSessionIdWithCiphertextLengthMod(mod);
        for (const spelling of [sessionId, ...aliasesOf(sessionId, 1), ...aliasesOf(sessionId, 2)]) {
          expect(await del(spelling)).toEqual(unknown);
        }
      }
    });
  });

  describe('legacy HTTP+SSE', () => {
    let server: Listening;
    const streams: AbortController[] = [];

    beforeAll(async () => {
      server = await listen({
        info: { name: 'canonical-legacy-sse', version: '1.0.0' },
        apps: [DeskApp],
        transport: { protocol: 'legacy' },
      } as FrontMcpConfigInput);
    }, SERVER_START_TIMEOUT_MS);

    afterAll(async () => {
      for (const stream of streams) stream.abort();
      await server.close();
    });

    /** Open `GET /sse` and return the message endpoint it names. */
    async function openSse(): Promise<URL> {
      const abort = new AbortController();
      streams.push(abort);
      const stream = await fetch(`${server.origin}/sse`, {
        headers: { accept: 'text/event-stream' },
        signal: abort.signal,
      });
      if (!stream.body) throw new Error(`GET /sse answered ${stream.status} with no body to read the endpoint from`);
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('the SSE stream ended before naming its endpoint');
        buffered += decoder.decode(value, { stream: true });
        const data = buffered.split('\n').find((line) => line.startsWith('data:'));
        if (data && buffered.includes('\n\n')) {
          // Keep reading in the background so the server can write answers to the stream
          void (async () => {
            try {
              for (;;) if ((await reader.read()).done) break;
            } catch {
              // aborted
            }
          })();
          return new URL(data.slice('data:'.length).trim(), server.origin);
        }
      }
    }

    async function postMessage(endpoint: URL, sessionId: string, method: string): Promise<number> {
      const url = new URL(endpoint);
      url.searchParams.set('sessionId', sessionId);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method,
          params:
            method === 'initialize'
              ? { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spec', version: '1' } }
              : {},
        }),
      });
      await response.text();
      return response.status;
    }

    it('refuses the message endpoint and DELETE for every other spelling, and ends the session on its own id once', async () => {
      const endpoint = await openSse();
      const sessionId = endpoint.searchParams.get('sessionId') ?? '';
      expect(isCanonicalSessionId(sessionId)).toBe(true);
      expect(await postMessage(endpoint, sessionId, 'initialize')).toBe(202);
      const unknown = await deleteSession(server.origin, UNKNOWN_ID);
      expect(unknown).toEqual({ status: 404, body: NOT_FOUND });

      const aliases = [...aliasesOf(sessionId, 1), ...aliasesOf(sessionId, 2)];
      expect(aliases.length).toBeGreaterThanOrEqual(15);
      for (const alias of aliases) {
        expect(await postMessage(endpoint, alias, 'tools/list')).toBe(404);
        expect(await deleteSession(server.origin, alias)).toEqual(unknown);
      }
      expect(await postMessage(endpoint, sessionId, 'tools/list')).toBe(202);

      expect((await deleteSession(server.origin, sessionId)).status).toBe(204);
      expect(await postMessage(endpoint, sessionId, 'tools/list')).toBe(404);
      expect(await deleteSession(server.origin, sessionId)).toEqual(unknown);
      for (const alias of aliases) expect(await postMessage(endpoint, alias, 'tools/list')).toBe(404);
    });
  });
});
