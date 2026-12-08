/**
 * E2E: the MCP files extension (`io.modelcontextprotocol/files`, experimental, #1833) against a real server: inline
 * files, the two-call upload (`upload_required`, the PUT, the retry), the size and digest checks, a reused
 * `requestState`, downloads with ranges, and clients that don't declare the extension.
 */
import { expect, test, type McpTestClient, type TestFile } from '@frontmcp/testing';

const FILES = 'io.modelcontextprotocol/files';
const DECLARES_FILES = { extensions: { [FILES]: { upload: {}, download: {} } } };
const PDF = new TextEncoder().encode('%PDF-1.7\nhello files\n%%EOF\n');

function pdf(extra: Partial<TestFile> = {}): TestFile {
  return { data: PDF, name: 'report.pdf', mimeType: 'application/pdf', ...extra };
}

test.describe('MCP files extension E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-files/src/main.ts',
    project: 'demo-e2e-files',
    publicMode: true,
    protocolVersion: '2026-07-28',
  });

  async function filesClient(server: {
    createClientBuilder(): { withCapabilities(c: object): { buildAndConnect(): Promise<McpTestClient> } };
  }) {
    return server.createClientBuilder().withCapabilities(DECLARES_FILES).buildAndConnect();
  }

  test('advertises the extension in server/discover', async ({ mcp }) => {
    const discovered = await mcp.discover();

    expect(discovered.capabilities.extensions?.[FILES]).toEqual({ upload: {}, maxInlineBytes: 65536 });
  });

  test('lists a file argument with the exact FileInput shape', async ({ mcp }) => {
    const tools = await mcp.tools.list();
    const save = tools.find((tool) => tool.name === 'save_document');
    const file = (save?.inputSchema.properties as Record<string, Record<string, unknown>>)['file'];

    expect(file['x-mcp-file']).toEqual({ accept: ['application/pdf'], maxSize: 1048576 });
    expect(file['required']).toEqual(['id', 'mimeType', 'size']);
    expect((file['properties'] as Record<string, unknown>)['size']).toEqual({ type: 'integer', minimum: 0 });
  });

  test('runs a tool with an inline file, without the client declaring the extension', async ({ mcp }) => {
    const result = await mcp.tools.callWithFiles('save_document', { folder: 'inbox' }, { file: pdf({ inline: true }) });

    expect(result).toBeSuccessful();
    expect(result.json()).toMatchObject({ folder: 'inbox', name: 'report.pdf', size: PDF.byteLength, header: '%PDF-' });
  });

  test('uploads a file out of band in two calls', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const first = await client.tools.call('save_document', {
        folder: 'inbox',
        file: client.files.inputOf(pdf()),
      });
      expect(first).toRequireUpload(['file-1']);

      const result = await client.tools.callWithFiles('save_document', { folder: 'inbox' }, { file: pdf() });

      expect(result).toBeSuccessful();
      expect(result.json()).toMatchObject({ name: 'report.pdf', size: PDF.byteLength, header: '%PDF-' });
      expect(JSON.stringify(result.raw)).not.toContain('/files/u/');
    } finally {
      await client.disconnect();
    }
  });

  test('uploads several files and an optional one in one call', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const result = await client.tools.callWithFiles(
        'bundle_files',
        {},
        {
          files: [
            { data: 'a,b\n1,2', name: 'one.csv', mimeType: 'text/csv' },
            { data: '', name: 'empty.txt', mimeType: 'text/plain' },
          ],
          note: { data: 'see attached', name: 'note.txt', mimeType: 'text/plain', inline: true },
        },
      );

      expect(result).toBeSuccessful();
      expect(result.json()).toMatchObject({
        count: 2,
        hasNote: true,
        files: [
          { name: 'one.csv', size: 7 },
          { name: 'empty.txt', size: 0 },
          { name: 'note.txt', size: 12 },
        ],
      });
    } finally {
      await client.disconnect();
    }
  });

  test('answers -32021 to an out-of-band file from a client that did not declare upload', async ({ mcp }) => {
    const result = await mcp.tools.call('save_document', { folder: 'inbox', file: mcp.files.inputOf(pdf()) });

    expect(result).toBeError(-32021);
    expect(result.error?.data).toMatchObject({ requiredCapabilities: { extensions: { [FILES]: { upload: {} } } } });
  });

  test('refuses a file over the tool maxSize before issuing a target', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const tooLarge = { ...client.files.inputOf(pdf()), size: 2 * 1024 * 1024 };
      const result = await client.tools.call('save_document', { folder: 'inbox', file: tooLarge });

      expect(result).toBeError('FILE_TOO_LARGE');
    } finally {
      await client.disconnect();
    }
  });

  test('refuses inline data over maxInlineBytes', async ({ mcp }) => {
    const big = new Uint8Array(70 * 1024).fill(65);
    const result = await mcp.tools.callWithFiles(
      'count_lines',
      {},
      { file: { data: big, name: 'big.txt', mimeType: 'text/plain', inline: true } },
    );

    expect(result).toBeError('FILE_TOO_LARGE');
  });

  test('refuses an upload whose bytes do not match the declared size', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const input = client.files.inputOf(pdf());
      const first = await client.tools.call('save_document', { folder: 'inbox', file: input });
      const [target] = (first.raw as unknown as { uploads: Parameters<McpTestClient['files']['upload']>[0][] }).uploads;

      const status = await client.files.upload(target, { ...pdf(), data: PDF.subarray(0, 10) });
      expect(status).toBe(400);

      const retry = await client.tools.call(
        'save_document',
        { folder: 'inbox', file: input },
        { requestState: (first.raw as unknown as { requestState: string }).requestState },
      );
      expect(retry).toBeError('FILE_NOT_UPLOADED');
    } finally {
      await client.disconnect();
    }
  });

  test('refuses bytes that do not match the digest', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const forged = { ...client.files.inputOf(pdf()), digest: { algorithm: 'sha-256', value: 'A'.repeat(43) } };
      const first = await client.tools.call('verify_checksum', { file: forged });
      const raw = first.raw as unknown as {
        uploads: Parameters<McpTestClient['files']['upload']>[0][];
        requestState: string;
      };
      expect(await client.files.upload(raw.uploads[0], pdf())).toBe(201);

      const retry = await client.tools.call('verify_checksum', { file: forged }, { requestState: raw.requestState });

      expect(retry).toBeError('FILE_CHECK_FAILED');
    } finally {
      await client.disconnect();
    }
  });

  test('refuses a second write to the same target', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const first = await client.tools.call('save_document', { folder: 'inbox', file: client.files.inputOf(pdf()) });
      const [target] = (first.raw as unknown as { uploads: Parameters<McpTestClient['files']['upload']>[0][] }).uploads;

      expect(await client.files.upload(target, pdf())).toBe(201);
      expect(await client.files.upload(target, pdf())).toBe(409);
    } finally {
      await client.disconnect();
    }
  });

  test('answers -32602 to changed arguments, a tampered requestState and a reused one', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const input = client.files.inputOf(pdf());
      const first = await client.tools.call('save_document', { folder: 'inbox', file: input });
      const raw = first.raw as unknown as {
        uploads: Parameters<McpTestClient['files']['upload']>[0][];
        requestState: string;
      };
      await client.files.upload(raw.uploads[0], pdf());
      const state = raw.requestState;
      const tampered = `${state.slice(0, 20)}${state[20] === 'A' ? 'B' : 'A'}${state.slice(21)}`;

      const changed = await client.tools.call(
        'save_document',
        { folder: 'other', file: input },
        { requestState: state },
      );
      const forged = await client.tools.call(
        'save_document',
        { folder: 'inbox', file: input },
        { requestState: tampered },
      );
      const reordered = await client.tools.call(
        'save_document',
        { file: input, folder: 'inbox' },
        { requestState: state },
      );
      const reused = await client.tools.call(
        'save_document',
        { folder: 'inbox', file: input },
        { requestState: state },
      );

      expect(changed).toBeError(-32602);
      expect(forged).toBeError(-32602);
      expect(reordered).toBeSuccessful();
      expect(reused).toBeError(-32602);
    } finally {
      await client.disconnect();
    }
  });

  test('runs a tool that is unsafe to repeat once for concurrent retries', async ({ server, mcp }) => {
    const client = await filesClient(server);
    try {
      const before = (await mcp.tools.call('run_count', { tool: 'save_document' })).json<{ runs: number }>().runs;
      const input = client.files.inputOf(pdf());
      const first = await client.tools.call('save_document', { folder: 'race', file: input });
      const raw = first.raw as unknown as {
        uploads: Parameters<McpTestClient['files']['upload']>[0][];
        requestState: string;
      };
      await client.files.upload(raw.uploads[0], pdf());

      const retries = await Promise.all(
        Array.from({ length: 4 }, () =>
          client.tools.call('save_document', { folder: 'race', file: input }, { requestState: raw.requestState }),
        ),
      );

      expect(retries.filter((retry) => retry.isSuccess)).toHaveLength(1);
      const after = (await mcp.tools.call('run_count', { tool: 'save_document' })).json<{ runs: number }>().runs;
      expect(after - before).toBe(1);
    } finally {
      await client.disconnect();
    }
  });

  test('refuses a file whose bytes are not a type the tool accepts', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const result = await client.tools.callWithFiles(
        'save_document',
        { folder: 'inbox' },
        { file: { data: 'not a pdf at all', name: 'fake.pdf', mimeType: 'application/pdf' } },
      );

      expect(result).toBeError('FILE_TYPE_REFUSED');
    } finally {
      await client.disconnect();
    }
  });

  test('offers a download in result _meta, served whole and by range', async ({ server }) => {
    const client = await filesClient(server);
    try {
      const result = await client.tools.call('export_report', { rows: 50 });
      const [target] = client.files.downloadsOf(result);

      expect(result.text()).toContain('Exported report.csv');
      expect(target).toMatchObject({ name: 'report.csv', mimeType: 'text/csv', credentials: 'omit' });
      expect(JSON.stringify(result.raw.content)).not.toContain(target.path ?? '');

      const whole = await client.files.download(target);
      const body = new Uint8Array(await whole.arrayBuffer());
      expect(whole.status).toBe(200);
      expect(body.byteLength).toBe(target.size);

      const part = await client.files.download(target, 'bytes=3-9');
      expect(part.status).toBe(206);
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(body.subarray(3, 10));
    } finally {
      await client.disconnect();
    }
  });

  test('a client without the extension gets no download, and -32021 where the tool needs one', async ({ mcp }) => {
    const plain = await mcp.tools.call('export_report', { rows: 5 });
    const required = await mcp.tools.call('export_report', { rows: 5, required: true });

    expect(plain).toBeSuccessful();
    expect(plain.text()).toContain('was not delivered');
    expect(plain.raw._meta?.[FILES]).toBeUndefined();
    expect(required).toBeError(-32021);
  });

  test('a 2025-11-25 client sends files inline and cannot upload', async ({ server }) => {
    const legacy = await server.createClient({ protocolVersion: '2025-11-25' });

    const inline = await legacy.tools.callWithFiles(
      'count_lines',
      {},
      { file: { data: 'a\nb\nc', name: 'x.txt', mimeType: 'text/plain', inline: true } },
    );
    const outOfBand = await legacy.tools.call('count_lines', {
      file: legacy.files.inputOf({ data: 'a\nb', name: 'x.txt', mimeType: 'text/plain' }),
    });

    expect(inline.json()).toEqual({ lines: 3 });
    expect(outOfBand).toBeError(-32021);
  });
});
