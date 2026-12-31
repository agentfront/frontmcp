/**
 * `mcp.skills` lists, gets and reads a server's skills (MCP Skills extension, SEP-2640) and checks each entry and
 * file against what the server published.
 */
import { sha256Hex } from '@frontmcp/utils';

import { McpProtocolError } from '../../errors';
import { McpTestClient } from '../mcp-test-client';

const BASE_URL = 'http://localhost:3003';
const SKILL_MD = '---\nname: notes\ndescription: Notes\n---\n\nTake notes.\n';
const NOTES = {
  uri: 'skill://notes/SKILL.md',
  frontmatter: { name: 'notes', description: 'Notes' },
  resources: [
    {
      uri: 'skill://notes/SKILL.md',
      digest: `sha256:${sha256Hex(new TextEncoder().encode(SKILL_MD))}`,
      size: SKILL_MD.length,
    },
  ],
};

interface JsonRpcRequestBody {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

type Answer = { result: unknown } | { error: { code: number; message: string } };

/** Stub `fetch`, answering `initialize` and handing every other request to `answer`. */
function stubFetch(answer: (method: string, params: Record<string, unknown>) => Answer): JsonRpcRequestBody[] {
  const requests: JsonRpcRequestBody[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
    requests.push(body);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const reply =
      body.method === 'initialize'
        ? {
            result: {
              protocolVersion: '2025-11-25',
              capabilities: {
                resources: {},
                extensions: { 'io.modelcontextprotocol/skills': { directoryRead: true } },
              },
              serverInfo: { name: 'test', version: '1.0.0' },
            },
          }
        : answer(body.method, body.params ?? {});
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return requests;
}

async function connectedClient(): Promise<McpTestClient> {
  const client = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true }).build();
  await client.connect();
  return client;
}

describe('McpTestClient skills', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('lists every page of skills/list', async () => {
    const requests = stubFetch((_method, params) => ({
      result: params['cursor'] === 'next' ? { skills: [NOTES] } : { skills: [], nextCursor: 'next' },
    }));
    const client = await connectedClient();

    expect((await client.skills.list()).skills).toEqual([NOTES]);
    expect(requests.filter((r) => r.method === 'skills/list').map((r) => r.params)).toEqual([{}, { cursor: 'next' }]);
  });

  it("reads a skill's SKILL.md and checks it against the entry", async () => {
    stubFetch((method, params) => ({
      result: method === 'skills/get' ? { skill: NOTES } : { contents: [{ uri: params['uri'], text: SKILL_MD }] },
    }));
    const client = await connectedClient();

    const skill = await client.skills.get('skill://notes/SKILL.md');

    await expect(client.skills.read(skill)).resolves.toMatchObject({ verified: true, frontmatter: NOTES.frontmatter });
  });

  it('refuses a file whose digest differs from the entry', async () => {
    stubFetch((_method, params) => ({
      result: { contents: [{ uri: params['uri'], text: SKILL_MD.replace('Take', 'Lose') }] },
    }));
    const client = await connectedClient();

    await expect(client.skills.read(NOTES)).rejects.toMatchObject({ reason: 'digest' });
  });

  it("throws the server's error as an McpProtocolError", async () => {
    stubFetch(() => ({ error: { code: -32602, message: 'No skill is served at skill://missing/SKILL.md' } }));
    const client = await connectedClient();

    const error = await client.skills.get('skill://missing/SKILL.md').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpProtocolError);
    expect(error).toMatchObject({ code: -32602 });
  });

  it('reads every page of a skill directory', async () => {
    stubFetch((_method, params) => ({
      result:
        params['cursor'] === 'next'
          ? { resources: [{ uri: 'skill://notes/SKILL.md', name: 'SKILL.md' }] }
          : {
              resources: [{ uri: 'skill://notes/assets', name: 'assets', mimeType: 'inode/directory' }],
              nextCursor: 'next',
            },
    }));
    const client = await connectedClient();

    expect((await client.skills.readDirectory('skill://notes')).map((child) => child.name)).toEqual([
      'assets',
      'SKILL.md',
    ]);
  });
});
