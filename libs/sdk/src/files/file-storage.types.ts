import type { UploadForm } from '@frontmcp/protocol';

/** Where a target points: an absolute `https` URL, or a path under the MCP address. Exactly one of them. */
export type FileTargetLocation = { url: string; path?: undefined } | { path: string; url?: undefined };

/** An upload target a storage issued, without the `fileId` and `expiresAt` FrontMCP adds. */
export type IssuedUploadTarget = FileTargetLocation & {
  method?: 'PUT' | 'POST';
  form?: UploadForm;
  headers?: Record<string, string>;
  credentials: 'omit' | 'include';
};

/** A download target a storage issued, without the file's name, type, size and digest FrontMCP adds. */
export type IssuedDownloadTarget = FileTargetLocation & {
  headers?: Record<string, string>;
  credentials: 'omit' | 'include';
};

export interface UploadTargetRequest {
  /** A random staging key FrontMCP chose for this one file of this one call. */
  key: string;
  /** An opaque key of the caller, the same on all of their calls, so that a storage can share its room between callers. */
  caller: string;
  /** The declared size: the target must refuse more bytes, and FrontMCP refuses fewer. */
  size: number;
  mimeType: string;
  /** The target stops working then: when the `requestState` it was issued under expires. */
  expiresAt: Date;
  /** The call came over stdio, where only `url` targets with `credentials: 'omit'` work. */
  stdio: boolean;
}

export interface DownloadTargetRequest {
  key: string;
  /** As in {@link UploadTargetRequest}. */
  caller: string;
  name?: string;
  mimeType: string;
  bytes: Uint8Array;
  expiresAt: Date;
  stdio: boolean;
}

/** Bytes that arrived at an upload target. */
export interface StagedUpload {
  size: number;
  /** A SHA-256 of the bytes the storage computed itself (base64url), when it has one. */
  sha256?: string;
  bytes(): Promise<Uint8Array>;
}

/** Which requests a storage FrontMCP serves answers: under `<MCP address>/files/`. */
export interface FileRouteRequest {
  kind: 'upload' | 'download';
  token: string;
}

/**
 * Where uploaded bytes wait between the two calls of an upload, and where offered files are fetched from. FrontMCP
 * picks a random key per file, binds it to the call's `requestState`, and confirms the bytes before the tool runs.
 * Bytes never travel through FrontMCP's state stores.
 */
export interface FileStorage {
  /** `'path'`: targets under the MCP address that FrontMCP serves (`serve()`); `'url'`: absolute `https` URLs. */
  readonly targets: 'path' | 'url';
  /** A target that takes one write of exactly `size` bytes until `expiresAt`; undefined when it can't issue one. */
  createUploadTarget(request: UploadTargetRequest): Promise<IssuedUploadTarget | undefined>;
  /** The bytes a completed write left at `key`; undefined while none arrived. */
  readUpload(key: string): Promise<StagedUpload | undefined>;
  /** Keep `bytes` and return where a client fetches them until `expiresAt`; undefined when it can't. */
  createDownloadTarget(request: DownloadTargetRequest): Promise<IssuedDownloadTarget | undefined>;
  /** Answers a request to one of its `path` targets. */
  serve?(request: Request, route: FileRouteRequest): Promise<Response>;
  /** Stops its timers. */
  dispose?(): void;
}
