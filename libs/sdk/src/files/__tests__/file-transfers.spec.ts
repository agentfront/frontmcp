import { createStorage, sha256Base64url } from '@frontmcp/utils';

import { InvalidRequestParamsError, MissingClientCapabilityError } from '../../errors';
import { FileRefusedError, UploadRequiredSignal } from '../../errors/files.errors';
import { SharedClaims } from '../../storage/shared-claims';
import { MrtrExchange } from '../../transport/mcp-20260728/mrtr';
import { computeRequestBinding, decodeRequestState } from '../../transport/mcp-20260728/request-state';
import { fileInputJsonSchema } from '../file-schema';
import { FileTransfers, type FileCall } from '../file-transfers';
import { declaredFilesOf, declaresFilesExtension } from '../files-declaration';
import { MemoryFileStorage } from '../memory-file-storage';
import { UploadClaims } from '../upload-claims';

const PDF = new TextEncoder().encode('%PDF-1.7 spec');
const SCHEMA = {
  type: 'object',
  properties: { file: fileInputJsonSchema({ accept: ['application/pdf'], maxSize: 1024 }) },
};
const BOTH = { upload: true, download: true };
const BINDING = { principal: 'alice', binding: computeRequestBinding('tools/call', { name: 'save' }) };

const pdfInput = (extra: Record<string, unknown> = {}) => ({
  id: 'file-1',
  name: 'a.pdf',
  mimeType: 'application/pdf',
  size: PDF.byteLength,
  digest: { algorithm: 'sha-256', value: sha256Base64url(PDF) },
  ...extra,
});

async function transfersWith(options: Parameters<typeof FileTransfers.create>[0] = {}) {
  const claims = new UploadClaims({ error: jest.fn() }, new SharedClaims(() => createStorage({ type: 'memory' })));
  const transfers = FileTransfers.create({ maxInlineBytes: 64, ...(options as object) }, 'server', claims);
  transfers.pathTargetsServed = true;
  return transfers;
}

function exchangeFor(state?: string, binding = BINDING): MrtrExchange {
  const decoded = decodeRequestState(state, binding);
  return new MrtrExchange({
    clientCapabilities: {},
    binding,
    carriedValues: decoded.ok ? decoded.carried : undefined,
    ...(state !== undefined && {
      receivedRequestState: { value: state, ...(!decoded.ok && { rejection: decoded.reason as 'expired' }) },
    }),
  });
}

function call(args: unknown, extra: Partial<FileCall> = {}): FileCall {
  return {
    schema: SCHEMA,
    args,
    declared: BOTH,
    exchange: exchangeFor(),
    stdio: false,
    caller: 'ada',
    countCall: async () => undefined,
    unsafeToRepeat: true,
    ...extra,
  };
}

async function uploadRequestOf(transfers: FileTransfers, args: unknown): Promise<UploadRequiredSignal> {
  const raised = await transfers.resolve(call(args)).catch((error: unknown) => error);
  if (!(raised instanceof UploadRequiredSignal)) throw new Error(`expected an upload request, got ${String(raised)}`);
  return raised;
}

async function putInto(transfers: FileTransfers, path: string | undefined, bytes: Uint8Array) {
  const response = await transfers.storage.serve!(
    new Request('http://localhost/x', {
      method: 'PUT',
      body: bytes as Uint8Array<ArrayBuffer>,
      headers: { 'content-type': 'application/octet-stream' },
    }),
    { kind: 'upload', token: (path ?? '').split('/').pop() ?? '' },
  );
  return response.status;
}

describe('FileTransfers', () => {
  let transfers: FileTransfers;

  beforeEach(async () => {
    transfers = await transfersWith();
  });

  afterEach(() => transfers.dispose());

  it('advertises upload where its targets are reachable, and the inline limit', async () => {
    expect(transfers.extensionSettings({ stdio: false })).toEqual({ upload: {}, maxInlineBytes: 64 });
    expect(transfers.extensionSettings({ stdio: true })).toEqual({ maxInlineBytes: 64 });
    const inlineOnly = await transfersWith({ upload: false, maxInlineBytes: 0 });
    expect(inlineOnly.extensionSettings({ stdio: false })).toEqual({});
    await inlineOnly.dispose();
  });

  it('checks an inline file and hands its bytes to the tool', async () => {
    const files = await transfers.resolve(call({ file: pdfInput({ data: Buffer.from(PDF).toString('base64') }) }));

    const handle = files.get(pdfInput() as never);
    expect(await handle.bytes()).toEqual(PDF);
    expect(handle.digest?.value).toBe(sha256Base64url(PDF));
    expect(await handle.text()).toBe('%PDF-1.7 spec');
  });

  it.each([
    ['inline data over maxInlineBytes', { size: 100, data: 'A'.repeat(136) }, 'FILE_TOO_LARGE'],
    ['data that is not base64 of size bytes', { data: '!!!!' }, 'FILE_CHECK_FAILED'],
    ['a null data member', { data: null }, 'FILE_REFUSED'],
    [
      'a digest that does not match',
      { data: Buffer.from(PDF).toString('base64'), digest: { algorithm: 'sha-256', value: 'A'.repeat(43) } },
      'FILE_CHECK_FAILED',
    ],
    ['a size over maxSize', { size: 2048 }, 'FILE_TOO_LARGE'],
    ['a declared type the tool does not take', { mimeType: 'image/png', name: 'a.png' }, 'FILE_TYPE_REFUSED'],
  ])('refuses %s with an isError result', async (_label, extra, code) => {
    const raised = await transfers.resolve(call({ file: pdfInput(extra) })).catch((error: unknown) => error);

    expect(raised).toBeInstanceOf(FileRefusedError);
    expect((raised as FileRefusedError).code).toBe(code);
  });

  it('refuses two files with one id, and more files than maxFiles', async () => {
    const schema = { type: 'object', properties: { files: { type: 'array', items: fileInputJsonSchema() } } };
    const twice = [pdfInput({ size: 0, digest: undefined }), pdfInput({ size: 0, digest: undefined })];

    await expect(transfers.resolve(call({ files: twice }, { schema }))).rejects.toThrow('Two files have the id');
    const few = await transfersWith({ maxFiles: 1 });
    await expect(few.resolve(call({ files: twice }, { schema }))).rejects.toThrow('at most 1 files');
    await few.dispose();
  });

  it('takes an empty file with no target, and checks its digest', async () => {
    const empty = pdfInput({
      size: 0,
      mimeType: 'text/plain',
      digest: { algorithm: 'sha-256', value: sha256Base64url(new Uint8Array()) },
    });
    const schema = { type: 'object', properties: { file: fileInputJsonSchema() } };

    const files = await transfers.resolve(
      call({ file: empty }, { schema, declared: { upload: false, download: false } }),
    );
    expect(await files.get('file-1').bytes()).toEqual(new Uint8Array());
    await expect(
      transfers.resolve(
        call({ file: { ...empty, digest: { algorithm: 'sha-256', value: 'A'.repeat(43) } } }, { schema }),
      ),
    ).rejects.toThrow('digest');
  });

  it('answers -32021 to an out-of-band file when the caller did not declare upload', async () => {
    const raised = await transfers
      .resolve(call({ file: pdfInput() }, { declared: { upload: false, download: false } }))
      .catch((error: unknown) => error);

    expect(raised).toBeInstanceOf(MissingClientCapabilityError);
    expect((raised as MissingClientCapabilityError).requiredCapabilities).toEqual({
      extensions: { 'io.modelcontextprotocol/files': { upload: {} } },
    });
  });

  it('refuses an out-of-band file when the server takes none', async () => {
    const inlineOnly = await transfersWith({ upload: false });

    await expect(inlineOnly.resolve(call({ file: pdfInput() }))).rejects.toThrow('inline only');
    await inlineOnly.dispose();
  });

  it('runs the two-call upload: targets first, then the checked bytes on the retry', async () => {
    const signal = await uploadRequestOf(transfers, { file: pdfInput() });
    expect(signal.uploads).toEqual([
      expect.objectContaining({ fileId: 'file-1', method: 'PUT', credentials: 'omit', expiresAt: expect.any(String) }),
    ]);
    expect(JSON.stringify(signal.requestState)).not.toContain('/files/u/');

    const early = await transfers
      .resolve(call({ file: pdfInput() }, { exchange: exchangeFor(signal.requestState) }))
      .catch((error: unknown) => error);
    expect((early as FileRefusedError).code).toBe('FILE_NOT_UPLOADED');

    expect(await putInto(transfers, signal.uploads[0].path, PDF)).toBe(201);
    const files = await transfers.resolve(call({ file: pdfInput() }, { exchange: exchangeFor(signal.requestState) }));
    expect(await files.get('file-1').bytes()).toEqual(PDF);
  });

  it('accepts an upload requestState once for a tool unsafe to repeat, and again for a safe one', async () => {
    // (Read once, as the server does for its answer: each read signs a state of its own)
    const { uploads, requestState } = await uploadRequestOf(transfers, { file: pdfInput() });
    await putInto(transfers, uploads[0].path, PDF);
    const retry = (unsafeToRepeat: boolean) =>
      transfers.resolve(call({ file: pdfInput() }, { exchange: exchangeFor(requestState), unsafeToRepeat }));

    await retry(false);
    await retry(false);
    await retry(true);
    await expect(retry(true)).rejects.toBeInstanceOf(InvalidRequestParamsError);
  });

  it('counts a call when its targets are issued, and not again on the first retry with the bytes', async () => {
    const countCall = jest.fn(async () => undefined);
    const inline = pdfInput({ data: Buffer.from(PDF).toString('base64') });
    await transfers.resolve(call({ file: inline }, { countCall }));
    expect(countCall).not.toHaveBeenCalled();

    const signal = await transfers.resolve(call({ file: pdfInput() }, { countCall })).catch((error: unknown) => error);
    const { uploads, requestState } = signal as UploadRequiredSignal;
    expect(countCall).toHaveBeenCalledTimes(1);

    await putInto(transfers, uploads[0].path, PDF);
    const retry = () =>
      transfers.resolve(
        call({ file: pdfInput() }, { countCall, exchange: exchangeFor(requestState), unsafeToRepeat: false }),
      );
    await retry();
    expect(countCall).toHaveBeenCalledTimes(1);
    await retry();
    expect(countCall).toHaveBeenCalledTimes(2);
  });

  it('issues no target to a call that is refused when it is counted', async () => {
    const createUploadTarget = jest.spyOn(transfers.storage, 'createUploadTarget');
    const countCall = () => Promise.reject(new Error('later'));

    await expect(transfers.resolve(call({ file: pdfInput() }, { countCall }))).rejects.toThrow('later');
    expect(createUploadTarget).not.toHaveBeenCalled();
  });

  it('answers -32602 to a requestState that failed verification', async () => {
    const signal = await uploadRequestOf(transfers, { file: pdfInput() });
    const other = { ...BINDING, principal: 'bob' };

    await expect(
      transfers.resolve(call({ file: pdfInput() }, { exchange: exchangeFor(signal.requestState, other) })),
    ).rejects.toBeInstanceOf(InvalidRequestParamsError);
  });

  it('refuses bytes whose type the tool does not take', async () => {
    const signal = await uploadRequestOf(transfers, { file: pdfInput({ digest: undefined }) });
    expect(await putInto(transfers, signal.uploads[0].path, new TextEncoder().encode('plain text 13'))).toBe(201);

    const raised = await transfers
      .resolve(call({ file: pdfInput({ digest: undefined }) }, { exchange: exchangeFor(signal.requestState) }))
      .catch((error: unknown) => error);
    expect((raised as FileRefusedError).code).toBe('FILE_TYPE_REFUSED');
  });

  it('offers downloads only to a caller that declared download', async () => {
    const declined = await transfers.resolve(call({}, { declared: { upload: true, download: false } }));
    expect(await declined.offer({ name: 'r.csv', mimeType: 'text/csv', data: 'a,b' })).toEqual({
      delivered: false,
      name: 'r.csv',
      size: 3,
    });
    expect(declined.resultMeta()).toBeUndefined();
    expect(() => declined.requireDownload()).toThrow(MissingClientCapabilityError);

    const files = await transfers.resolve(call({}));
    expect((await files.offer({ name: 'r.csv', mimeType: 'text/csv', data: 'a,b' })).delivered).toBe(true);
    expect(files.resultMeta()).toEqual({
      'io.modelcontextprotocol/files': {
        downloads: [
          expect.objectContaining({
            name: 'r.csv',
            mimeType: 'text/csv',
            size: 3,
            digest: { algorithm: 'sha-256', value: sha256Base64url(new TextEncoder().encode('a,b')) },
            credentials: 'omit',
            path: expect.stringMatching(/^\/files\/d\//),
          }),
        ],
      },
    });
  });
});

describe('declaredFilesOf()', () => {
  const ctxOf = (settings: unknown, protocolVersion = '2026-07-28') => ({
    protocolVersion,
    mrtrExchange: { clientCapabilities: { extensions: { 'io.modelcontextprotocol/files': settings } } },
  });

  it('reads what a 2026-07-28 request declared, and nothing from an older one or an unknown revision', () => {
    expect(declaredFilesOf(ctxOf({ upload: {}, download: {} }))).toEqual({ upload: true, download: true });
    expect(declaredFilesOf(ctxOf({ upload: true }))).toEqual({ upload: false, download: false });
    expect(declaredFilesOf(ctxOf({ upload: {} }, '2025-11-25'))).toEqual({ upload: false, download: false });
    expect(declaredFilesOf(ctxOf({ upload: {}, revision: 'next' }))).toEqual({ upload: false, download: false });
    expect(declaresFilesExtension(ctxOf({}))).toBe(true);
    expect(declaresFilesExtension({})).toBe(false);
  });
});
