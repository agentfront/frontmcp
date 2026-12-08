/**
 * MCP extension "File Uploads and Downloads" (`io.modelcontextprotocol/files`), draft revision, protocol 2026-07-28
 * and later. Experimental: the working group can change it before it becomes an Extensions Track SEP.
 *
 * @see https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
 */

export const FILES_EXTENSION_ID = 'io.modelcontextprotocol/files' as const;

/** The JSON Schema keyword that marks a file argument. */
export const FILE_INPUT_KEYWORD = 'x-mcp-file' as const;

/** The `resultType` of an upload request. */
export const UPLOAD_REQUIRED_RESULT_TYPE = 'upload_required' as const;

/** The settings a peer declares for the extension: the server in `server/discover`, the client in each request. */
export interface FilesExtensionSettings {
  /** The sender supports out-of-band uploads and the `upload_required` result type. */
  upload?: Record<string, never>;
  /** Clients only: the client accepts download targets. */
  download?: Record<string, never>;
  /** Servers only: the largest total decoded size of inline `data` the server accepts in one request. */
  maxInlineBytes?: number;
  /** Changes when a revision of the extension makes a breaking change; absent is the initial revision. */
  revision?: string;
}

/** The value of `x-mcp-file`. */
export interface FileInputDescriptor {
  /** Media types or dot-prefixed extensions for a file picker. */
  accept?: string[];
  /** Maximum decoded size of each file in bytes, for inline and out-of-band transfer. */
  maxSize?: number;
}

/** SHA-256 over the original bytes, base64url without padding. */
export interface FileDigest {
  algorithm: 'sha-256';
  value: string;
}

/** A file argument's value. */
export interface FileInput {
  /** 1 to 128 characters, unique within the call. */
  id: string;
  name?: string;
  /** `application/octet-stream` if unknown. */
  mimeType: string;
  /** Decoded size in bytes. */
  size: number;
  digest?: FileDigest;
  /** RFC 4648 base64 of the bytes; absent with `size` above 0 asks for an out-of-band upload. */
  data?: string;
}

/** Fields sent before the file in a `multipart/form-data` upload. */
export interface UploadForm {
  fields: Array<{ name: string; value: string }>;
  fileField: string;
}

/** Where a client sends one file's bytes. Exactly one of `url` and `path`. */
export interface UploadTarget {
  fileId: string;
  url?: string;
  /** Path under the MCP address. */
  path?: string;
  /** Defaults to `PUT`. */
  method?: 'PUT' | 'POST';
  form?: UploadForm;
  headers?: Record<string, string>;
  credentials: 'omit' | 'include';
  /** RFC 3339: the latest advisory start of the transfer. */
  expiresAt?: string;
  _meta?: Record<string, unknown>;
}

/** The `upload_required` result of a `tools/call` that needs file bytes before the tool runs. */
export interface UploadRequiredResult {
  resultType: typeof UPLOAD_REQUIRED_RESULT_TYPE;
  uploads: UploadTarget[];
  /** Opaque to the client, which echoes it on the retry. */
  requestState: string;
  _meta?: Record<string, unknown>;
}

/** Where a client fetches one file a tool returned. Exactly one of `url` and `path`. */
export interface DownloadTarget {
  name?: string;
  mimeType: string;
  size: number;
  digest?: FileDigest;
  url?: string;
  path?: string;
  headers?: Record<string, string>;
  credentials: 'omit' | 'include';
  expiresAt?: string;
  _meta?: Record<string, unknown>;
}

/** A `CallToolResult`'s `_meta[FILES_EXTENSION_ID]`. */
export interface ResultFilesMeta {
  downloads: DownloadTarget[];
}
