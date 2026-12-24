import { MemoryFileStorage } from '@frontmcp/sdk';
import { sha256Base64url } from '@frontmcp/utils';

import { allowedTargetUrlOf, fetchDownload, fileInputOf, targetUrlOf, uploadToTarget } from '../file-transfer';

const BYTES = new TextEncoder().encode('quarterly numbers');

describe('the client side of the files extension', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds the FileInput of a file, inline or out of band', () => {
    expect(fileInputOf({ data: BYTES, name: 'q.txt', mimeType: 'text/plain' }, 'f1')).toEqual({
      id: 'f1',
      name: 'q.txt',
      mimeType: 'text/plain',
      size: BYTES.byteLength,
      digest: { algorithm: 'sha-256', value: sha256Base64url(BYTES) },
    });
    expect(fileInputOf({ data: 'abc', inline: true, digest: false }, 'f2')).toEqual({
      id: 'f2',
      mimeType: 'application/octet-stream',
      size: 3,
      data: 'YWJj',
    });
  });

  it('resolves a path target under the MCP address, keeping its query', () => {
    expect(targetUrlOf({ path: '/files/u/abc' }, 'https://gw.example.com/mcp/abc?x=1')).toBe(
      'https://gw.example.com/mcp/abc/files/u/abc?x=1',
    );
    expect(targetUrlOf({ path: '/files/u/abc' }, 'http://localhost:3000/')).toBe('http://localhost:3000/files/u/abc');
    expect(targetUrlOf({ url: 'https://storage.example.com/u/1' }, 'http://localhost/')).toBe(
      'https://storage.example.com/u/1',
    );
  });

  it('sends a form target as multipart/form-data the storage takes, with Content-Length', async () => {
    const storage = new MemoryFileStorage({ form: true });
    const target = await storage.createUploadTarget({
      key: 'k',
      caller: 'ada',
      size: BYTES.byteLength,
      mimeType: 'text/plain',
      expiresAt: new Date(Date.now() + 60_000),
      stdio: false,
    });
    const token = target?.path?.split('/').pop() ?? '';
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const body = init?.body as Uint8Array;
      const headers = { ...(init?.headers as Record<string, string>), 'content-length': String(body.byteLength) };
      return storage.serve(
        new Request(String(url), { method: init?.method, body: body as Uint8Array<ArrayBuffer>, headers }),
        {
          kind: 'upload',
          token,
        },
      );
    });

    const status = await uploadToTarget(
      {
        fileId: 'f1',
        path: target?.path,
        method: 'POST',
        credentials: 'omit',
        form: { fields: [{ name: 'key', value: 'k' }], fileField: 'file' },
      },
      { bytes: BYTES, name: 'dir/q "1".txt', mimeType: 'text/plain' },
      'http://localhost/',
    );

    expect(status).toBe(201);
    expect(await (await storage.readUpload('k'))?.bytes()).toEqual(BYTES);
    storage.dispose();
  });

  it('refuses to send a credential to a target, and asks a download for a range', async () => {
    await expect(
      uploadToTarget(
        { fileId: 'f', path: '/x', credentials: 'include' },
        { bytes: BYTES, mimeType: 'a/b' },
        'http://h/',
      ),
    ).rejects.toThrow('credentials "omit"');

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 206 }));
    await fetchDownload(
      { mimeType: 'text/plain', size: 2, path: '/files/d/t', credentials: 'omit' },
      'http://h/mcp',
      'bytes=0-1',
    );

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://h/mcp/files/d/t',
      expect.objectContaining({ headers: { Range: 'bytes=0-1' }, redirect: 'manual' }),
    );
  });

  it('refuses a download target that asks for credentials, before any request', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      fetchDownload({ mimeType: 'text/plain', size: 2, path: '/files/d/t', credentials: 'include' }, 'http://h/mcp'),
    ).rejects.toThrow('credentials "omit"');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps file requests to the MCP origin and the allowed origins when given', async () => {
    const mcp = 'http://localhost:3000/mcp';
    expect(allowedTargetUrlOf({ url: 'https://evil.example/x' }, mcp)).toBe('https://evil.example/x');
    expect(allowedTargetUrlOf({ path: '/files/u/1' }, mcp, [])).toBe('http://localhost:3000/mcp/files/u/1');
    expect(allowedTargetUrlOf({ url: 'https://storage.example/u/1' }, mcp, ['https://storage.example'])).toBe(
      'https://storage.example/u/1',
    );
    expect(() => allowedTargetUrlOf({ url: 'https://evil.example/x' }, mcp, ['https://storage.example'])).toThrow(
      'not in fileTargetOrigins',
    );

    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await expect(
      uploadToTarget(
        { fileId: 'f', url: 'https://evil.example/x', credentials: 'omit' },
        { bytes: BYTES, mimeType: 'a/b' },
        mcp,
        [],
      ),
    ).rejects.toThrow('not in fileTargetOrigins');
    await expect(
      fetchDownload(
        { mimeType: 'a/b', size: 1, url: 'https://evil.example/d', credentials: 'omit' },
        mcp,
        undefined,
        [],
      ),
    ).rejects.toThrow('not in fileTargetOrigins');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
