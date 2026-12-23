/**
 * The MCP files extension (`io.modelcontextprotocol/files`, experimental draft) on the server: the settings FrontMCP
 * advertises, the checks of a call's file arguments, the two-call upload (`upload_required`, then the retry), and
 * the download targets a result lists.
 */
import {
  FILES_EXTENSION_ID,
  type FileDigest,
  type FileInput,
  type FilesExtensionSettings,
  type UploadTarget,
} from '@frontmcp/protocol';
import {
  base64Decode,
  base64urlEncode,
  randomBytes,
  sha256Base64url,
  sha256Hex,
  type RootStorage,
} from '@frontmcp/utils';

import { FILES_DEFAULTS, type FilesOptions } from '../common/metadata/files.metadata';
import { InvalidRequestParamsError, MissingClientCapabilityError } from '../errors';
import { FileRefusedError, UploadRequiredSignal } from '../errors/files.errors';
import { collectFileArguments, type FileArgument } from './file-arguments';
import { MAX_FILE_ID_LENGTH } from './file-schema';
import type { FileStorage } from './file-storage.types';
import { areBytesAccepted, isDeclaredTypeAccepted } from './file-type';
import type { DeclaredFiles } from './files-declaration';
import { MemoryFileStorage } from './memory-file-storage';
import type { FileHandle, FileOffer, OfferedFile, ToolFiles } from './tool-files.types';

/** The `requestState` value that records the upload request a call was issued. */
const UPLOAD_RECORD = 'io.modelcontextprotocol/files';
const MAX_DOWNLOADS_PER_RESULT = 10;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const DIGEST_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** `@FrontMcp({ files })` with every default applied. */
export interface FilesSettings {
  upload: boolean;
  download: boolean;
  maxInlineBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  uploadTtlMs: number;
  downloadTtlMs: number;
  toolsList: 'show' | 'hide';
}

/** The part of a 2026-07-28 MRTR exchange an upload uses: the values its `requestState` carries. */
export interface FilesExchange {
  carried(name: string): string | undefined;
  carry(name: string, value: string | undefined): void;
  requestState(): string;
  settle?(): Promise<void>;
  expireStateAt(epochMs: number): void;
  readonly receivedRequestState?: string;
  readonly stateRejection?: string;
}

/** One `tools/call` whose files FrontMCP resolves before the tool runs. */
export interface FileCall {
  /** The tool's input JSON Schema, where `x-mcp-file` marks its file arguments. */
  schema: unknown;
  args: unknown;
  declared: DeclaredFiles;
  /** The 2026-07-28 exchange of the request; undefined on older revisions and in-process calls. */
  exchange?: FilesExchange;
  stdio: boolean;
  /** The caller, as a file storage is told. */
  caller: string;
  /** Counts the call against its rate limits, which can refuse it. */
  countCall(): Promise<void>;
  /** Running the tool twice is unsafe: its upload `requestState` is accepted once. */
  unsafeToRepeat: boolean;
}

interface UploadRecord {
  exp: number;
  files: Array<{ id: string; key: string; size: number; mimeType: string }>;
}

function secondsLeft(record: UploadRecord): number {
  return Math.ceil((record.exp - Date.now()) / 1000);
}

/** Atomic "first one wins" marks in storage every instance shares. */
export interface ClaimStore {
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  close(): Promise<void>;
}

/** A claim store on a `@frontmcp/utils` storage: `set` with `ifNotExists`, read back to see who won. */
export function claimStoreOf(storage: Pick<RootStorage, 'get' | 'set' | 'disconnect'>): ClaimStore {
  return {
    async claim(key, ttlSeconds) {
      const mark = base64urlEncode(randomBytes(16));
      await storage.set(key, mark, { ifNotExists: true, ttlSeconds: Math.max(1, ttlSeconds) });
      return (await storage.get(key)) === mark;
    },
    close: () => storage.disconnect(),
  };
}

export function resolveFilesSettings(options: boolean | FilesOptions, runtime: 'browser' | 'server'): FilesSettings {
  const given = typeof options === 'object' ? options : {};
  return {
    upload: given.upload ?? runtime !== 'browser',
    download: given.download ?? runtime !== 'browser',
    maxInlineBytes: given.maxInlineBytes ?? FILES_DEFAULTS.maxInlineBytes,
    maxFileBytes: given.maxFileBytes ?? FILES_DEFAULTS.maxFileBytes,
    maxFiles: given.maxFiles ?? FILES_DEFAULTS.maxFiles,
    uploadTtlMs: (given.uploadTtl ?? FILES_DEFAULTS.uploadTtl) * 1000,
    downloadTtlMs: (given.downloadTtl ?? FILES_DEFAULTS.downloadTtl) * 1000,
    toolsList: given.toolsList ?? 'show',
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digestMatches(bytes: Uint8Array, digest: FileDigest | undefined, computed?: string): boolean {
  return digest === undefined || (computed ?? sha256Base64url(bytes)) === digest.value;
}

/** The `FileInput` a file argument holds, or the reason it is not one. */
function fileInputOf(argument: FileArgument): FileInput | string {
  const value = argument.value as Record<string, unknown>;
  const { id, name, mimeType, size, digest, data } = value;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_FILE_ID_LENGTH)
    return 'its id is not 1 to 128 characters';
  if (typeof mimeType !== 'string') return 'it has no mimeType';
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return 'its size is not a byte count';
  if (name !== undefined && typeof name !== 'string') return 'its name is not a string';
  if (Object.hasOwn(value, 'data') && typeof data !== 'string') return 'its data is not base64 text';
  if (digest !== undefined) {
    if (!isObject(digest) || digest['algorithm'] !== 'sha-256' || typeof digest['value'] !== 'string') {
      return 'its digest is not a sha-256 digest';
    }
    if (!DIGEST_PATTERN.test(digest['value'])) return 'its digest is not base64url without padding';
  }
  if (argument.requiresDigest && digest === undefined) return 'the tool requires its sha-256 digest';
  return value as unknown as FileInput;
}

function decodeInline(data: string, size: number): Uint8Array | undefined {
  if (data.length !== Math.ceil(size / 3) * 4 || !BASE64_PATTERN.test(data)) return undefined;
  const bytes = base64Decode(data);
  return bytes.byteLength === size ? bytes : undefined;
}

class CheckedFile implements FileHandle {
  readonly name?: string;
  readonly mimeType: string;
  readonly digest?: FileDigest;

  constructor(
    readonly id: string,
    input: FileInput,
    readonly size: number,
    private readonly load: () => Promise<Uint8Array>,
  ) {
    this.name = input.name;
    this.digest = input.digest && { algorithm: 'sha-256', value: input.digest.value };
    this.mimeType = input.mimeType;
  }

  bytes(): Promise<Uint8Array> {
    return this.load();
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.load();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(await this.load());
  }

  stream(): ReadableStream<Uint8Array> {
    const load = this.load;
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(await load());
        controller.close();
      },
    });
  }
}

/** The files of one call and the downloads its result offers: what a tool reads as `this.files`. */
export class CallFiles implements ToolFiles {
  private readonly offered: Array<Record<string, unknown>> = [];

  constructor(
    private readonly handles: FileHandle[],
    private readonly transfers: FileTransfers,
    private readonly call: Pick<FileCall, 'declared' | 'stdio' | 'caller'>,
  ) {}

  get(file: FileInput | string): FileHandle {
    const id = typeof file === 'string' ? file : file?.id;
    const handle = this.handles.find((candidate) => candidate.id === id);
    if (!handle) throw new FileRefusedError(`This call passed no file with id "${String(id)}"`, 'FILE_REFUSED');
    return handle;
  }

  list(): FileHandle[] {
    return [...this.handles];
  }

  get canOffer(): boolean {
    return this.call.declared.download && this.transfers.offersDownloads(this.call.stdio);
  }

  requireDownload(): void {
    if (this.canOffer) return;
    throw new MissingClientCapabilityError(
      { extensions: { [FILES_EXTENSION_ID]: { download: {} } } },
      "This app can't receive files from this tool, so the tool didn't run",
    );
  }

  async offer(file: FileOffer): Promise<OfferedFile> {
    const bytes =
      typeof file.data === 'string'
        ? new TextEncoder().encode(file.data)
        : file.data instanceof Uint8Array
          ? file.data
          : new Uint8Array(file.data);
    const declined = { delivered: false, name: file.name, size: bytes.byteLength };
    if (!this.canOffer || this.offered.length >= MAX_DOWNLOADS_PER_RESULT) return declined;
    const expiresAt = new Date(Date.now() + this.transfers.settings.downloadTtlMs);
    const target = await this.transfers.storage.createDownloadTarget({
      key: base64urlEncode(randomBytes(32)),
      caller: this.call.caller,
      name: file.name,
      mimeType: file.mimeType,
      bytes,
      expiresAt,
      stdio: this.call.stdio,
    });
    if (!target) return declined;
    this.offered.push({
      name: file.name,
      mimeType: file.mimeType,
      size: bytes.byteLength,
      digest: { algorithm: 'sha-256', value: sha256Base64url(bytes) },
      ...target,
      expiresAt: expiresAt.toISOString(),
    });
    return { delivered: true, name: file.name, size: bytes.byteLength };
  }

  /** The result `_meta` that lists the offered files; undefined when none was offered. */
  resultMeta(): Record<string, unknown> | undefined {
    return this.offered.length > 0 ? { [FILES_EXTENSION_ID]: { downloads: [...this.offered] } } : undefined;
  }
}

/** The files extension of one scope: its settings, its storage, and the marks of used upload `requestState`s. */
export class FileTransfers {
  constructor(
    readonly settings: FilesSettings,
    readonly storage: FileStorage,
    private readonly claims: ClaimStore,
  ) {}

  static create(options: boolean | FilesOptions, runtime: 'browser' | 'server', claims: ClaimStore): FileTransfers {
    const storage = (typeof options === 'object' && options.storage) || new MemoryFileStorage();
    return new FileTransfers(resolveFilesSettings(options, runtime), storage, claims);
  }

  /** Whether FrontMCP serves the routes of the storage's `path` targets: false where the scope serves no HTTP. */
  pathTargetsServed = false;

  /** Whether a caller can reach the storage's targets: a `path` target needs the served routes, and no stdio. */
  private reachable(stdio: boolean): boolean {
    return this.storage.targets === 'url' || (this.pathTargetsServed && !stdio);
  }

  /** Whether this server takes files out of band from a caller. */
  takesUploads(stdio: boolean): boolean {
    return this.settings.upload && this.reachable(stdio);
  }

  /** Whether this server offers downloads to a caller. */
  offersDownloads(stdio: boolean): boolean {
    return this.settings.download && this.reachable(stdio);
  }

  /** What `server/discover` advertises. */
  extensionSettings(caller: { stdio: boolean }): FilesExtensionSettings {
    return {
      ...(this.takesUploads(caller.stdio) && { upload: {} }),
      ...(this.settings.maxInlineBytes > 0 && { maxInlineBytes: this.settings.maxInlineBytes }),
    };
  }

  /**
   * The checked files of a call. Throws `FileRefusedError` (an `isError` result) for a file the server can't take,
   * `MissingClientCapabilityError` (`-32021`) for an out-of-band file from a caller that did not declare `upload`,
   * `UploadRequiredSignal` for the first call of an upload, and `InvalidRequestParamsError` (`-32602`) for a retry
   * whose `requestState` failed verification or was used.
   *
   * A call with out-of-band files is counted here: before its targets are issued, and not again on the first retry that
   * brings the bytes.
   */
  async resolve(call: FileCall): Promise<CallFiles> {
    const files = this.checkedInputs(collectFileArguments(call.schema, call.args));
    const handles: FileHandle[] = [];
    const outOfBand: Array<{ input: FileInput; argument: FileArgument }> = [];
    let inlineBytes = 0;

    for (const { input, argument } of files) {
      if (input.size === 0) {
        handles.push(this.emptyFile(input));
      } else if (input.data !== undefined) {
        inlineBytes += input.size;
        if (inlineBytes > this.settings.maxInlineBytes) {
          throw new FileRefusedError(
            this.settings.maxInlineBytes === 0
              ? 'This server takes no files inline; the client must upload them'
              : `Files sent inline may total at most ${this.settings.maxInlineBytes} bytes per call`,
            'FILE_TOO_LARGE',
            input.id,
          );
        }
        handles.push(this.inlineFile(input, argument));
      } else {
        outOfBand.push({ input, argument });
      }
    }

    if (outOfBand.length > 0) handles.push(...(await this.uploadedFiles(outOfBand, call)));
    const byId = new Map(handles.map((handle) => [handle.id, handle]));
    return new CallFiles(
      files.map(({ input }) => byId.get(input.id) as FileHandle),
      this,
      call,
    );
  }

  dispose(): Promise<void> {
    this.storage.dispose?.();
    return this.claims.close();
  }

  private checkedInputs(argumentsOfCall: FileArgument[]): Array<{ input: FileInput; argument: FileArgument }> {
    if (argumentsOfCall.length > this.settings.maxFiles) {
      throw new FileRefusedError(`A call may pass at most ${this.settings.maxFiles} files`, 'FILE_REFUSED');
    }
    const ids = new Set<string>();
    return argumentsOfCall.map((argument) => {
      const input = fileInputOf(argument);
      if (typeof input === 'string') throw new FileRefusedError(`The file at ${argument.path} is not valid: ${input}`);
      if (ids.has(input.id))
        throw new FileRefusedError(`Two files have the id "${input.id}"`, 'FILE_REFUSED', input.id);
      ids.add(input.id);
      const maxSize = Math.min(argument.descriptor.maxSize ?? Number.MAX_SAFE_INTEGER, this.settings.maxFileBytes);
      if (input.size > maxSize) {
        throw new FileRefusedError(
          `The file "${input.name ?? input.id}" is ${input.size} bytes; this tool takes files of at most ${maxSize} bytes`,
          'FILE_TOO_LARGE',
          input.id,
        );
      }
      if (input.size > 0 && !isDeclaredTypeAccepted(argument.descriptor.accept, input.mimeType, input.name)) {
        throw new FileRefusedError(
          `This tool doesn't take ${input.mimeType} files; it takes ${argument.descriptor.accept?.join(', ')}`,
          'FILE_TYPE_REFUSED',
          input.id,
        );
      }
      return { input, argument };
    });
  }

  private emptyFile(input: FileInput): FileHandle {
    const empty = new Uint8Array();
    if (input.data !== undefined && input.data !== '') {
      throw new FileRefusedError(`The file "${input.id}" has size 0 but carries data`, 'FILE_CHECK_FAILED', input.id);
    }
    if (!digestMatches(empty, input.digest)) {
      throw new FileRefusedError(
        `The digest of the empty file "${input.id}" does not match`,
        'FILE_CHECK_FAILED',
        input.id,
      );
    }
    return new CheckedFile(input.id, input, 0, async () => empty);
  }

  private inlineFile(input: FileInput, argument: FileArgument): FileHandle {
    const bytes = decodeInline(input.data as string, input.size);
    if (!bytes) {
      throw new FileRefusedError(
        `The inline data of "${input.id}" is not base64 of ${input.size} bytes`,
        'FILE_CHECK_FAILED',
        input.id,
      );
    }
    this.checkBytes(input, argument, bytes);
    return new CheckedFile(input.id, input, bytes.byteLength, async () => bytes);
  }

  private checkBytes(input: FileInput, argument: FileArgument, bytes: Uint8Array, computed?: string): void {
    if (!digestMatches(bytes, input.digest, computed)) {
      throw new FileRefusedError(`The bytes of "${input.id}" do not match its digest`, 'FILE_CHECK_FAILED', input.id);
    }
    if (!areBytesAccepted(argument.descriptor.accept, bytes, input.mimeType, input.name)) {
      throw new FileRefusedError(
        `The bytes of "${input.id}" are not a type this tool takes (${argument.descriptor.accept?.join(', ')})`,
        'FILE_TYPE_REFUSED',
        input.id,
      );
    }
  }

  private async uploadedFiles(
    files: Array<{ input: FileInput; argument: FileArgument }>,
    call: FileCall,
  ): Promise<FileHandle[]> {
    if (!this.takesUploads(call.stdio)) {
      throw new FileRefusedError(
        this.settings.maxInlineBytes > 0
          ? `This server takes files inline only, up to ${this.settings.maxInlineBytes} bytes per call`
          : 'This server has no way to take these files',
        'FILES_NOT_ACCEPTED',
      );
    }
    if (!call.declared.upload || !call.exchange) {
      throw new MissingClientCapabilityError(
        { extensions: { [FILES_EXTENSION_ID]: { upload: {} } } },
        "This app can't send files to this tool, so the tool didn't run",
      );
    }
    const { exchange } = call;
    if (exchange.receivedRequestState !== undefined && exchange.stateRejection !== undefined) {
      throw new InvalidRequestParamsError('requestState is not valid for this call: start a new call');
    }
    const record = this.recordOf(exchange);
    if (!record) return this.requestUpload(files, call, exchange);
    return this.confirmUpload(files, record, call, exchange);
  }

  private recordOf(exchange: FilesExchange): UploadRecord | undefined {
    const carried = exchange.carried(UPLOAD_RECORD);
    if (carried === undefined) return undefined;
    try {
      const record = JSON.parse(carried) as UploadRecord;
      return typeof record.exp === 'number' && Array.isArray(record.files) ? record : undefined;
    } catch {
      return undefined;
    }
  }

  private async requestUpload(
    files: Array<{ input: FileInput; argument: FileArgument }>,
    call: FileCall,
    exchange: FilesExchange,
  ): Promise<never> {
    await call.countCall();
    const several = files.length > 1;
    const now = Date.now();
    const exp = now + this.settings.uploadTtlMs * (several ? 2 : 1);
    const startBy = new Date(Math.min(now + (several ? 75 : 20) * 60_000, now + (exp - now) / 2)).toISOString();
    const uploads: UploadTarget[] = [];
    const record: UploadRecord = { exp, files: [] };
    for (const { input } of files) {
      const key = base64urlEncode(randomBytes(32));
      const target = await this.storage.createUploadTarget({
        key,
        caller: call.caller,
        size: input.size,
        mimeType: input.mimeType,
        expiresAt: new Date(exp),
        stdio: call.stdio,
      });
      if (!target) throw new FileRefusedError('This server has no way to take these files', 'FILES_NOT_ACCEPTED');
      uploads.push({ fileId: input.id, ...target, expiresAt: startBy });
      record.files.push({ id: input.id, key, size: input.size, mimeType: input.mimeType });
    }
    exchange.carry(UPLOAD_RECORD, JSON.stringify(record));
    exchange.expireStateAt(exp);
    throw new UploadRequiredSignal(uploads, exchange);
  }

  private async confirmUpload(
    files: Array<{ input: FileInput; argument: FileArgument }>,
    record: UploadRecord,
    call: FileCall,
    exchange: FilesExchange,
  ): Promise<FileHandle[]> {
    const handles: FileHandle[] = [];
    for (const { input, argument } of files) {
      const staged = record.files.find((file) => file.id === input.id);
      if (!staged || staged.size !== input.size || staged.mimeType !== input.mimeType) {
        throw new InvalidRequestParamsError('requestState is not valid for this call: start a new call');
      }
      const upload = await this.storage.readUpload(staged.key);
      if (!upload) {
        throw new FileRefusedError(
          `The bytes of "${input.name ?? input.id}" have not arrived, so the tool didn't run`,
          'FILE_NOT_UPLOADED',
          input.id,
        );
      }
      if (upload.size !== input.size) {
        throw new FileRefusedError(
          `"${input.name ?? input.id}" arrived with ${upload.size} bytes, not ${input.size}`,
          'FILE_CHECK_FAILED',
          input.id,
        );
      }
      const bytes = await upload.bytes();
      if (bytes.byteLength !== input.size) {
        throw new FileRefusedError(`"${input.name ?? input.id}" did not arrive whole`, 'FILE_CHECK_FAILED', input.id);
      }
      this.checkBytes(input, argument, bytes, upload.sha256);
      handles.push(new CheckedFile(input.id, input, bytes.byteLength, async () => bytes));
    }
    if (call.unsafeToRepeat) await this.consume(exchange, record);
    if (!(await this.claims.claim(`counted:${record.files[0].key}`, secondsLeft(record)))) await call.countCall();
    exchange.expireStateAt(record.exp);
    return handles;
  }

  private async consume(exchange: FilesExchange, record: UploadRecord): Promise<void> {
    const state = exchange.receivedRequestState ?? '';
    if (!(await this.claims.claim(`consumed:${sha256Hex(state)}`, secondsLeft(record)))) {
      throw new InvalidRequestParamsError('requestState was already used: start a new call');
    }
  }
}
