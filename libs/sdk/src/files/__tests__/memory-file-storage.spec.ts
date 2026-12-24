import { sha256Base64url } from '@frontmcp/utils';

import { FileRefusedError } from '../../errors/files.errors';
import { MemoryFileStorage } from '../memory-file-storage';

const BYTES = new TextEncoder().encode('hello, files');
const inAnHour = () => new Date(Date.now() + 3_600_000);

function tokenOf(path: string | undefined): string {
  return (path ?? '').split('/').pop() ?? '';
}

function put(storage: MemoryFileStorage, token: string, body: Uint8Array, contentType = 'application/octet-stream') {
  return storage.serve(
    new Request('http://localhost/files/u/x', {
      method: 'PUT',
      body: body as Uint8Array<ArrayBuffer>,
      headers: { 'content-type': contentType, 'content-length': String(body.byteLength) },
    }),
    { kind: 'upload', token },
  );
}

describe('MemoryFileStorage', () => {
  let storage: MemoryFileStorage;

  beforeEach(() => {
    storage = new MemoryFileStorage({ maxBytes: 1024 });
  });

  afterEach(() => storage.dispose());

  it('issues a one-write PUT path target and keeps the bytes it took', async () => {
    const target = await storage.createUploadTarget({
      key: 'k1',
      caller: 'ada',
      size: BYTES.byteLength,
      mimeType: 'text/plain',
      expiresAt: inAnHour(),
      stdio: false,
    });
    expect(target).toMatchObject({
      method: 'PUT',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(target?.path).toMatch(/^\/files\/u\/[A-Za-z0-9_-]{43}$/);
    expect(await storage.readUpload('k1')).toBeUndefined();

    expect((await put(storage, tokenOf(target?.path), BYTES)).status).toBe(201);
    expect((await put(storage, tokenOf(target?.path), BYTES)).status).toBe(409);

    const staged = await storage.readUpload('k1');
    expect(staged).toMatchObject({ size: BYTES.byteLength, sha256: sha256Base64url(BYTES) });
    expect(await staged?.bytes()).toEqual(BYTES);
  });

  it('refuses a body of another size or type, and keeps the target open for a good one', async () => {
    const target = await storage.createUploadTarget({
      key: 'k2',
      caller: 'ada',
      size: BYTES.byteLength,
      mimeType: 'text/plain',
      expiresAt: inAnHour(),
      stdio: false,
    });
    const token = tokenOf(target?.path);

    expect((await put(storage, token, BYTES.subarray(0, 3))).status).toBe(400);
    expect((await put(storage, token, new Uint8Array(BYTES.byteLength + 1))).status).toBe(413);
    expect((await put(storage, token, BYTES, 'application/json')).status).toBe(415);
    expect((await put(storage, token, BYTES)).status).toBe(201);
  });

  it('answers 404 for an unknown or expired target, and issues none over stdio', async () => {
    const expired = await storage.createUploadTarget({
      key: 'k3',
      caller: 'ada',
      size: 1,
      mimeType: 'text/plain',
      expiresAt: new Date(Date.now() - 1),
      stdio: false,
    });

    expect((await put(storage, 'unknown', BYTES)).status).toBe(404);
    expect((await put(storage, tokenOf(expired?.path), new Uint8Array(1))).status).toBe(404);
    expect(
      await storage.createUploadTarget({
        key: 'k4',
        caller: 'ada',
        size: 1,
        mimeType: 'a/b',
        expiresAt: inAnHour(),
        stdio: true,
      }),
    ).toBeUndefined();
  });

  it('refuses a target past its byte budget', async () => {
    await expect(
      storage.createUploadTarget({
        key: 'big',
        caller: 'ada',
        size: 2048,
        mimeType: 'a/b',
        expiresAt: inAnHour(),
        stdio: false,
      }),
    ).rejects.toBeInstanceOf(FileRefusedError);
  });

  it("keeps room for others: one caller's files hold half of it, or one larger file, until they expire", async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const inAMinute = () => new Date(now + 60_000);
    let files = 0;
    const declare = (caller: string, size: number) =>
      storage
        .createUploadTarget({ key: `f${++files}`, caller, size, mimeType: 'a/b', expiresAt: inAMinute(), stdio: false })
        .then(
          (target) => target !== undefined,
          (error: FileRefusedError) => error.code,
        );

    expect(await declare('ada', 512)).toBe(true);
    expect(await declare('ada', 1)).toBe('FILE_TOO_LARGE');
    expect(await declare('bob', 100)).toBe(true);
    const bytes = new Uint8Array(400);
    const offer = { key: 'd', caller: 'bob', mimeType: 'a/b', bytes, expiresAt: inAMinute(), stdio: false };
    expect(await storage.createDownloadTarget(offer)).toBeDefined();
    expect(await declare('bob', 13)).toBe('FILE_TOO_LARGE');

    now += 60_001;
    expect(await declare('ada', 1000)).toBe(true);
    expect(await declare('bob', 25)).toBe('FILE_TOO_LARGE');
    expect(await declare('bob', 24)).toBe(true);
    jest.restoreAllMocks();
  });

  it('takes a multipart form POST in form mode', async () => {
    const formStorage = new MemoryFileStorage({ form: true });
    const target = await formStorage.createUploadTarget({
      key: 'f1',
      caller: 'ada',
      size: BYTES.byteLength,
      mimeType: 'text/plain',
      expiresAt: inAnHour(),
      stdio: false,
    });
    expect(target).toMatchObject({ method: 'POST', form: { fields: [], fileField: 'file' } });

    const form = new FormData();
    form.append('file', new Blob([BYTES as Uint8Array<ArrayBuffer>], { type: 'text/plain' }), 'a.txt');
    const request = new Request('http://localhost/files/u/x', { method: 'POST', body: form });
    const body = new Uint8Array(await request.clone().arrayBuffer());
    const sized = new Request('http://localhost/files/u/x', {
      method: 'POST',
      body: body as Uint8Array<ArrayBuffer>,
      headers: { 'content-type': request.headers.get('content-type') ?? '', 'content-length': String(body.byteLength) },
    });

    expect((await formStorage.serve(sized, { kind: 'upload', token: tokenOf(target?.path) })).status).toBe(201);
    expect(await (await formStorage.readUpload('f1'))?.bytes()).toEqual(BYTES);
    formStorage.dispose();
  });

  it('serves a download whole, by range, and by HEAD', async () => {
    const target = await storage.createDownloadTarget({
      key: 'd1',
      caller: 'ada',
      name: 'notes "v1".txt',
      mimeType: 'text/plain',
      bytes: BYTES,
      expiresAt: inAnHour(),
      stdio: false,
    });
    const get = (headers: Record<string, string> = {}, method = 'GET') =>
      storage.serve(new Request('http://localhost/files/d/x', { method, headers }), {
        kind: 'download',
        token: tokenOf(target?.path),
      });

    const whole = await get();
    expect(whole.status).toBe(200);
    expect(whole.headers.get('etag')).toBe(`"${sha256Base64url(BYTES)}"`);
    expect(whole.headers.get('content-disposition')).toBe('attachment; filename="notes _v1_.txt"');
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(BYTES);

    const part = await get({ range: 'bytes=0-4' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 0-4/${BYTES.byteLength}`);
    expect(await part.text()).toBe('hello');

    expect(await (await get({ range: 'bytes=-5' })).text()).toBe('files');
    expect((await get({ range: 'bytes=100-' })).status).toBe(416);
    expect((await get({}, 'HEAD')).headers.get('content-length')).toBe(String(BYTES.byteLength));
  });
});
