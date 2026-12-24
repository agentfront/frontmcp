/**
 * The MCP files extension through the 2026-07-28 dispatcher: `server/discover` advertises it, a `tools/call` with an
 * out-of-band file is answered `upload_required`, and the retry runs the tool with the bytes it uploaded.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import type { FileInput } from '@frontmcp/protocol';
import { sha256Base64url } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';
import { fileInput } from '../../../files/file-input';
import { computeRequestBinding } from '../request-state';

const FILES = 'io.modelcontextprotocol/files';
const TEXT = new TextEncoder().encode('line one\nline two');

@Tool({
  name: 'count_lines',
  inputSchema: { file: fileInput({ accept: ['text/plain'] }), label: z.string() },
  annotations: { readOnlyHint: true },
})
class CountLinesTool extends ToolContext {
  async execute(input: { file: FileInput; label: string }) {
    const text = await this.files.get(input.file).text();
    return { label: input.label, lines: text.split('\n').length };
  }
}

@Tool({
  name: 'count_lines_hourly',
  inputSchema: { file: fileInput({ accept: ['text/plain'] }), label: z.string() },
  rateLimit: { maxRequests: 1, windowMs: 3_600_000 },
})
class CountLinesHourlyTool extends CountLinesTool {}

@App({ id: 'docs', name: 'Docs', tools: [CountLinesTool, CountLinesHourlyTool] })
class DocsApp {}

const fileArg = {
  id: 'f1',
  name: 'a.txt',
  mimeType: 'text/plain',
  size: TEXT.byteLength,
  digest: { algorithm: 'sha-256', value: sha256Base64url(TEXT) },
};
const declares = { extensions: { [FILES]: { upload: {}, download: {} } } };

describe('files extension over protocol 2026-07-28', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'files-spec', version: '1.0.0' },
      apps: [DocsApp],
      files: true,
    });
  });

  it('advertises upload and the inline limit in server/discover', async () => {
    const { message } = await rpc20260728(server.handler, 'server/discover');

    expect((message.result?.['capabilities'] as { extensions: Record<string, unknown> }).extensions[FILES]).toEqual({
      upload: {},
      maxInlineBytes: 1048576,
    });
  });

  it('answers upload_required with content [], then runs the tool on the retry', async () => {
    const args = { label: 'x', file: fileArg };
    const first = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'count_lines', arguments: args },
      { capabilities: declares },
    );
    const result = first.message.result as {
      resultType: string;
      content: unknown[];
      uploads: Array<{ path: string; headers: Record<string, string> }>;
      requestState: string;
    };

    expect(result.resultType).toBe('upload_required');
    expect(result.content).toEqual([]);
    expect(result.uploads).toHaveLength(1);

    const put = await server.handler(
      new Request(`http://localhost${result.uploads[0].path}`, {
        method: 'PUT',
        body: TEXT as Uint8Array<ArrayBuffer>,
        headers: { ...result.uploads[0].headers, 'content-length': String(TEXT.byteLength) },
      }),
    );
    expect(put.status).toBe(201);

    const reordered = { file: fileArg, label: 'x' };
    const retry = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'count_lines', arguments: reordered, requestState: result.requestState },
      { capabilities: declares },
    );

    expect(retry.message.result?.['structuredContent']).toEqual({ label: 'x', lines: 2 });
  });

  it("counts the call that declares a file against the tool's rateLimit, and its retry with the bytes not again", async () => {
    const call = async (requestState?: string) => {
      const params = { name: 'count_lines_hourly', arguments: { label: 'x', file: fileArg }, requestState };
      const { message } = await rpc20260728(server.handler, 'tools/call', params, { capabilities: declares });
      return message;
    };
    const { uploads, requestState } = (await call()).result as {
      uploads: Array<{ path: string }>;
      requestState: string;
    };
    await server.handler(
      new Request(`http://localhost${uploads[0].path}`, {
        method: 'PUT',
        body: TEXT as Uint8Array<ArrayBuffer>,
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(TEXT.byteLength) },
      }),
    );

    expect((await call(requestState)).result?.['structuredContent']).toEqual({ label: 'x', lines: 2 });
    expect(JSON.stringify(await call())).toContain('Rate limit exceeded');
  });

  it('binds a requestState to the arguments as JSON values, whatever their member order', () => {
    expect(computeRequestBinding('tools/call', { name: 't', arguments: { a: 1, b: { c: 2, d: 3 } } })).toBe(
      computeRequestBinding('tools/call', { name: 't', arguments: { b: { d: 3, c: 2 }, a: 1 } }),
    );
  });
});
