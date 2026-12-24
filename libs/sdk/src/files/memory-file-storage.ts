import { base64urlEncode, randomBytes, sha256Base64url, sha256Hex } from '@frontmcp/utils';

import { FileRefusedError } from '../errors/files.errors';
import type {
  DownloadTargetRequest,
  FileRouteRequest,
  FileStorage,
  IssuedDownloadTarget,
  IssuedUploadTarget,
  StagedUpload,
  UploadTargetRequest,
} from './file-storage.types';

export interface MemoryFileStorageOptions {
  /**
   * The most bytes held at once, staged uploads and offered files together; half of it for the files of one caller.
   * @default 268435456 (256 MiB)
   */
  maxBytes?: number;
  /** Issue `multipart/form-data` POST targets instead of PUT targets. @default false */
  form?: boolean;
}

interface UploadSlot {
  key: string;
  caller: string;
  size: number;
  expiresAt: number;
  state: 'open' | 'writing' | 'done';
  bytes?: Uint8Array;
  sha256?: string;
}

interface DownloadSlot {
  caller: string;
  name?: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  expiresAt: number;
}

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const FORM_OVERHEAD_BYTES = 64 * 1024;
const SWEEP_INTERVAL_MS = 60_000;
const FILE_FIELD = 'file';
const RANGE_PATTERN = /^bytes=(\d{0,15})-(\d{0,15})$/;

function status(code: number, headers?: Record<string, string>): Response {
  return new Response(null, { status: code, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function essenceOf(contentType: string | null): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

/** A `Content-Disposition` file name with no quote, backslash or control character. */
function safeFileName(name: string | undefined): string {
  let safe = '';
  for (const char of name ?? '') {
    const code = char.charCodeAt(0);
    safe += code < 0x20 || code === 0x7f || char === '"' || char === '\\' || code > 0x7e ? '_' : char;
  }
  return safe || 'file';
}

async function readCapped(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array | 'too-large'> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      return 'too-large';
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Files kept in this process's memory, behind `path` targets FrontMCP serves under the MCP address: each upload
 * target takes one write of the declared size, and everything expires with the `requestState` it was issued under.
 * One caller's files hold at most half of the room, or one larger file.
 * For one instance and development; several instances need a shared storage.
 */
export class MemoryFileStorage implements FileStorage {
  readonly targets = 'path' as const;
  private readonly maxBytes: number;
  private readonly form: boolean;
  private readonly uploads = new Map<string, UploadSlot>();
  private readonly uploadsByKey = new Map<string, UploadSlot>();
  private readonly downloads = new Map<string, DownloadSlot>();
  private heldBytes = 0;
  private readonly heldByCaller = new Map<string, number>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(options: MemoryFileStorageOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.form = options.form === true;
  }

  async createUploadTarget(request: UploadTargetRequest): Promise<IssuedUploadTarget | undefined> {
    if (request.stdio) return undefined;
    this.reserve(request.caller, request.size);
    const token = this.newToken();
    const slot: UploadSlot = {
      key: request.key,
      caller: request.caller,
      size: request.size,
      expiresAt: request.expiresAt.getTime(),
      state: 'open',
    };
    this.uploads.set(sha256Hex(token), slot);
    this.uploadsByKey.set(request.key, slot);
    const path = `/files/u/${token}`;
    if (this.form) {
      return { path, method: 'POST', form: { fields: [], fileField: FILE_FIELD }, credentials: 'omit' };
    }
    return { path, method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, credentials: 'omit' };
  }

  async readUpload(key: string): Promise<StagedUpload | undefined> {
    const slot = this.uploadsByKey.get(key);
    if (!slot || slot.state !== 'done' || !slot.bytes || this.expired(slot)) return undefined;
    const bytes = slot.bytes;
    return { size: bytes.byteLength, sha256: slot.sha256, bytes: async () => bytes };
  }

  async createDownloadTarget(request: DownloadTargetRequest): Promise<IssuedDownloadTarget | undefined> {
    if (request.stdio) return undefined;
    this.reserve(request.caller, request.bytes.byteLength);
    const token = this.newToken();
    this.downloads.set(sha256Hex(token), {
      caller: request.caller,
      name: request.name,
      mimeType: request.mimeType,
      bytes: request.bytes,
      sha256: sha256Base64url(request.bytes),
      expiresAt: request.expiresAt.getTime(),
    });
    return { path: `/files/d/${token}`, credentials: 'omit' };
  }

  async serve(request: Request, route: FileRouteRequest): Promise<Response> {
    this.sweep();
    return route.kind === 'upload' ? this.acceptUpload(request, route.token) : this.sendDownload(request, route.token);
  }

  dispose(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  private newToken(): string {
    this.startSweeper();
    return base64urlEncode(randomBytes(32));
  }

  private reserve(caller: string, size: number): void {
    this.sweep();
    const held = this.heldByCaller.get(caller) ?? 0;
    const pastShare = held > 0 && held + size > this.maxBytes / 2;
    if (pastShare || this.heldBytes + size > this.maxBytes) {
      throw new FileRefusedError('The server has no room for this file now; try again later', 'FILE_TOO_LARGE');
    }
    this.heldBytes += size;
    this.heldByCaller.set(caller, held + size);
  }

  private release(caller: string, size: number): void {
    this.heldBytes -= size;
    const held = (this.heldByCaller.get(caller) ?? 0) - size;
    if (held > 0) this.heldByCaller.set(caller, held);
    else this.heldByCaller.delete(caller);
  }

  private expired(slot: { expiresAt: number }): boolean {
    return Date.now() >= slot.expiresAt;
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    (this.sweeper as { unref?: () => void }).unref?.();
  }

  private sweep(): void {
    for (const [hash, slot] of this.uploads) {
      if (!this.expired(slot)) continue;
      this.uploads.delete(hash);
      this.uploadsByKey.delete(slot.key);
      this.release(slot.caller, slot.size);
    }
    for (const [hash, slot] of this.downloads) {
      if (!this.expired(slot)) continue;
      this.downloads.delete(hash);
      this.release(slot.caller, slot.bytes.byteLength);
    }
  }

  private async acceptUpload(request: Request, token: string): Promise<Response> {
    const slot = this.uploads.get(sha256Hex(token));
    if (!slot || this.expired(slot)) return status(404);
    const expected = this.form ? 'POST' : 'PUT';
    if (request.method !== expected) return status(405, { Allow: expected });
    if (slot.state !== 'open') return status(409);
    slot.state = 'writing';
    try {
      const bytes = this.form ? await this.formFileOf(request, slot.size) : await this.bodyOf(request, slot.size);
      if (typeof bytes === 'number') {
        slot.state = 'open';
        return status(bytes);
      }
      slot.bytes = bytes;
      slot.sha256 = sha256Base64url(bytes);
      slot.state = 'done';
      return status(201);
    } catch {
      slot.state = 'open';
      return status(400);
    }
  }

  private async bodyOf(request: Request, size: number): Promise<Uint8Array | number> {
    if (essenceOf(request.headers.get('content-type')) !== 'application/octet-stream') return 415;
    const length = request.headers.get('content-length');
    if (length !== null && Number(length) !== size) return Number(length) > size ? 413 : 400;
    const bytes = request.body ? await readCapped(request.body, size) : new Uint8Array();
    if (bytes === 'too-large') return 413;
    return bytes.byteLength === size ? bytes : 400;
  }

  private async formFileOf(request: Request, size: number): Promise<Uint8Array | number> {
    if (essenceOf(request.headers.get('content-type')) !== 'multipart/form-data') return 415;
    const length = Number(request.headers.get('content-length') ?? Number.NaN);
    if (!(length <= size + FORM_OVERHEAD_BYTES)) return 413;
    const file = (await request.formData()).get(FILE_FIELD);
    if (file === null || typeof file === 'string') return 400;
    const bytes = new Uint8Array(await file.arrayBuffer());
    return bytes.byteLength === size ? bytes : 400;
  }

  private sendDownload(request: Request, token: string): Response {
    const slot = this.downloads.get(sha256Hex(token));
    if (!slot || this.expired(slot)) return status(404);
    if (request.method !== 'GET' && request.method !== 'HEAD') return status(405, { Allow: 'GET, HEAD' });
    const size = slot.bytes.byteLength;
    const headers: Record<string, string> = {
      'Content-Type': slot.mimeType,
      'Content-Disposition': `attachment; filename="${safeFileName(slot.name)}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes',
      ETag: `"${slot.sha256}"`,
    };
    const range = request.headers.get('range');
    const bounds = range === null ? undefined : rangeOf(range, size);
    if (bounds === 'unsatisfiable') return status(416, { 'Content-Range': `bytes */${size}` });
    const [start, end] = bounds ?? [0, size - 1];
    const body = slot.bytes.subarray(start, end + 1);
    if (bounds) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = String(body.byteLength);
    return new Response(request.method === 'HEAD' ? null : (body as Uint8Array<ArrayBuffer>), {
      status: bounds ? 206 : 200,
      headers,
    });
  }
}

/** One `bytes=` range of a file of `size` bytes; undefined for a header this does not serve as a range. */
function rangeOf(header: string, size: number): [number, number] | 'unsatisfiable' | undefined {
  const match = RANGE_PATTERN.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return undefined;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return [Math.max(0, size - suffix), size - 1];
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || start > end) return 'unsatisfiable';
  return [start, end];
}
