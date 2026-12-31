/** What the skills client asks a server for, how much it reads of an answer, and which answers it refuses. */
import { sha256Hex } from '@frontmcp/utils';

import type { SkillsExtensionEntry } from '../../skill/sep-2640/sep-2640.skill-entry';
import { McpStatelessClient } from '../../transport/mcp-20260728';
import { SkillsExtensionClient, type SkillsClientOptions, type SkillsServerCapabilities } from '../skills-client';

const MiB = 1024 * 1024;
const ROOT = 'skill://ops/runbook';
const SKILL_MD = '---\nname: runbook\ndescription: Run\n---\n\nGo.\n';
const EXTENSION = 'io.modelcontextprotocol/skills';

const fileOf = (uri: string, content: string | Uint8Array) => {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return { uri, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength };
};
const entryWith = (...files: Array<{ uri: string; digest: string; size: number }>): SkillsExtensionEntry => ({
  uri: `${ROOT}/SKILL.md`,
  frontmatter: { name: 'runbook', description: 'Run' },
  resources: [fileOf(`${ROOT}/SKILL.md`, SKILL_MD), ...files],
});

function clientOf(
  answer: (method: string, params: Record<string, unknown>) => unknown,
  options?: SkillsClientOptions,
  capabilities?: SkillsServerCapabilities,
) {
  const sent: Array<{ method: string; uri: unknown; maxResponseBytes?: number }> = [];
  const client = new SkillsExtensionClient(
    {
      request: async (method, params, { maxResponseBytes } = {}) => {
        sent.push({ method, uri: params['uri'], maxResponseBytes });
        return answer(method, params);
      },
      capabilities: () => capabilities,
    },
    options,
  );
  return { client, sent };
}

describe('SkillsExtensionClient and the capabilities of the server', () => {
  it('asks a server without the extension for nothing', async () => {
    const { client, sent } = clientOf(() => ({}), undefined, { extensions: {} });

    await expect(client.list()).resolves.toEqual({ skills: [] });
    await expect(client.get(`${ROOT}/SKILL.md`)).rejects.toThrow(EXTENSION);
    await expect(client.read(entryWith())).rejects.toThrow(EXTENSION);
    await expect(client.readDirectory(ROOT)).rejects.toThrow('directoryRead');
    expect(sent).toEqual([]);
  });

  it('reads directories only where the server says that it can', async () => {
    const without = clientOf(() => ({ resources: [] }), undefined, { extensions: { [EXTENSION]: {} } });
    const withIt = clientOf(() => ({ resources: [] }), undefined, {
      extensions: { [EXTENSION]: { directoryRead: true } },
    });

    await expect(without.client.readDirectory(ROOT)).rejects.toThrow('directoryRead');
    await expect(withIt.client.readDirectory(ROOT)).resolves.toEqual([]);
    expect([without.sent.length, withIt.sent.length]).toEqual([0, 1]);
  });
});

describe('SkillsExtensionClient listings', () => {
  const good = { ...entryWith(), uri: 'skill://a/runbook/SKILL.md', resources: 'dynamic' };
  const twice = { ...good, uri: 'skill://b/runbook/SKILL.md' };
  const bad = { ...good, uri: 'skill://b/other/SKILL.md' };
  const pages = (_method: string, { cursor }: Record<string, unknown>) =>
    cursor ? { skills: [twice] } : { skills: [good, twice, bad], nextCursor: 'more' };

  it('refuses an invalid entry and every copy of a skill listed twice, on any page', async () => {
    const error = await clientOf(pages)
      .client.list()
      .catch((caught: { problems: string[] }) => caught);

    expect(error).toMatchObject({ reason: 'entry' });
    expect((error as { problems: string[] }).problems.map((line) => line.slice(0, 2))).toEqual(['#1', '#2', '#3']);
  });

  it('returns the valid ones and names the others with skipInvalid', async () => {
    const { skills, invalid } = await clientOf(pages, { skipInvalid: true }).client.list();

    expect(skills).toEqual([good]);
    expect(invalid?.map(({ index, uri }) => [index, uri])).toEqual([
      [1, twice.uri],
      [2, bad.uri],
      [3, twice.uri],
    ]);
  });
});

describe('SkillsExtensionClient files', () => {
  it('finds a file however its name is percent-encoded, and refuses two spellings of one', async () => {
    const entry = entryWith(fileOf(`${ROOT}/docs/Q&A.md`, 'q'));
    const { client, sent } = clientOf((_method, { uri }) => ({ contents: [{ uri, text: 'q' }] }));

    for (const ref of ['docs/Q&A.md', 'docs/Q%26A.md']) await client.read(entry, ref);

    expect(sent.map(({ uri }) => uri)).toEqual([`${ROOT}/docs/Q&A.md`, `${ROOT}/docs/Q&A.md`]);
    const twoSpellings = entryWith(fileOf(`${ROOT}/docs/Q&A.md`, 'q'), fileOf(`${ROOT}/docs/Q%26A.md`, 'q'));
    await expect(client.read(twoSpellings)).rejects.toMatchObject({ reason: 'entry' });
  });

  it('takes a query for no part of a name', async () => {
    const encoded = `${ROOT}/notes%3Fdraft`;
    const { client } = clientOf(() => ({ contents: [{ uri: `${ROOT}/notes?draft`, text: 'q' }] }));

    await expect(client.read(entryWith(fileOf(encoded, 'q')), 'notes?draft')).rejects.toMatchObject({
      reason: 'unlisted',
    });
    // Nor is an answer for one address the file at the other
    await expect(client.read(entryWith(fileOf(encoded, 'q')), 'notes%3Fdraft')).rejects.toThrow('returned no contents');
    await expect(client.read(entryWith(fileOf(`${ROOT}/notes`, 'q')), '%6Eotes?x')).rejects.toMatchObject({
      reason: 'unlisted',
    });
  });

  it.each([
    ['two contents for the file', [{ text: 'x' }, { text: 'y' }]],
    ['text and a blob', [{ text: 'x', blob: 'eA==' }]],
    ['neither', [{}]],
    ['a blob that is not base64', [{ blob: '!!eA==!!' }]],
  ])('refuses %s', async (_name, contents) => {
    const uri = `${ROOT}/a.bin`;
    const { client } = clientOf(() => ({ contents: contents.map((content) => ({ uri, ...content })) }));

    await expect(client.read(entryWith(fileOf(uri, 'x')), 'a.bin')).rejects.toMatchObject({ reason: 'contents' });
  });

  it('compares with the entry as it was when the read began', async () => {
    const entry = entryWith();
    const { client } = clientOf((_method, { uri }) => {
      entry.frontmatter = { name: 'runbook', description: 'Changed' };
      return { contents: [{ uri, text: SKILL_MD }] };
    });

    await expect(client.read(entry)).resolves.toMatchObject({ verified: true });
  });

  it('refuses a skill above the limits before it asks for a file', async () => {
    const many = Array.from({ length: 512 }, (_, index) => fileOf(`${ROOT}/${index}.txt`, ''));
    const large = { ...fileOf(`${ROOT}/a.bin`, 'x'), size: 16 * MiB };
    const answer = (_method: string, { uri }: Record<string, unknown>) => ({ contents: [{ uri, text: SKILL_MD }] });
    const strict = clientOf(answer);
    const raised = clientOf(answer, { limits: { files: 513, bytes: 17 * MiB } });

    for (const files of [many, [large]]) {
      await expect(strict.client.read(entryWith(...files))).rejects.toMatchObject({ reason: 'limits' });
      await expect(raised.client.read(entryWith(...files))).resolves.toMatchObject({ verified: true });
    }
    await expect(strict.client.read(entryWith(...many.slice(1)))).resolves.toMatchObject({ verified: true });
    expect(strict.sent).toHaveLength(1);
  });

  it('reads no more of an answer than the file can take', async () => {
    const answer = (_method: string, { uri }: Record<string, unknown>) => ({ contents: [{ uri, text: 'x' }] });
    const byDefault = clientOf(answer);
    const lowered = clientOf(answer, { maxResponseBytes: 1000 });
    const entry = entryWith(fileOf(`${ROOT}/a.txt`, 'x'));

    await byDefault.client.read(entry, 'a.txt');
    await lowered.client.read(entry, 'a.txt');

    expect(byDefault.sent[0].maxResponseBytes).toBe(6 + 64 * 1024);
    expect(lowered.sent[0].maxResponseBytes).toBe(1000);
  });

  it('refuses a file of a dynamic skill that is larger than a whole skill may be', async () => {
    const { client } = clientOf((_method, { uri }) => ({ contents: [{ uri, text: 'xx' }] }), { limits: { bytes: 1 } });

    await expect(client.read({ ...entryWith(), resources: 'dynamic' }, 'a.txt')).rejects.toMatchObject({
      reason: 'size',
    });
  });
});

describe('SkillsExtensionClient over McpStatelessClient', () => {
  /** A server whose one skill file takes `wire` in the answer. */
  function overHttp(content: { text?: string; blob?: string }, asEvents: boolean) {
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const { id, params } = JSON.parse(String(init?.body)) as { id: number; params: { uri: string } };
      const message = { jsonrpc: '2.0', id, result: { contents: [{ uri: params.uri, ...content }] } };
      const body = asEvents ? `data: ${JSON.stringify(message)}\n\n` : JSON.stringify(message);
      return new Response(body, {
        headers: { 'content-type': asEvents ? 'text/event-stream' : 'application/json' },
      });
    }) as typeof fetch;
    return new SkillsExtensionClient(new McpStatelessClient({ url: 'http://localhost/mcp', fetchImpl }));
  }

  it.each([false, true])('reads files whose answer is larger than 16 MiB (as events: %s)', async (asEvents) => {
    const binary = new Uint8Array(13 * MiB).fill(7);
    const controls = '\u0001'.repeat(3 * MiB);

    const read = await overHttp({ blob: Buffer.from(binary).toString('base64') }, asEvents).read(
      entryWith(fileOf(`${ROOT}/model.bin`, binary)),
      'model.bin',
    );
    const text = await overHttp({ text: controls }, asEvents).read(
      entryWith(fileOf(`${ROOT}/controls.txt`, controls)),
      'controls.txt',
    );

    expect([read.verified, read.bytes.byteLength]).toEqual([true, 13 * MiB]);
    expect([text.verified, text.bytes.byteLength]).toEqual([true, 3 * MiB]);
  });

  it.each([false, true])('stops at an answer far above the listed size (as events: %s)', async (asEvents) => {
    const client = overHttp({ text: 'x'.repeat(MiB) }, asEvents);

    await expect(client.read(entryWith(fileOf(`${ROOT}/a.txt`, 'x')), 'a.txt')).rejects.toThrow(
      'larger than 65542 bytes',
    );
  });
});
