import type { FileDigest, FileInput } from '@frontmcp/protocol';

/** A file a call passed, with its bytes checked: read it as bytes, text or a stream. */
export interface FileHandle {
  /** The `FileInput.id` the client chose. */
  readonly id: string;
  readonly name?: string;
  /** The type the client declared; FrontMCP checked the bytes against the tool's `accept`. */
  readonly mimeType: string;
  /** The size of the bytes, checked. */
  readonly size: number;
  /** The SHA-256 FrontMCP verified against the bytes; undefined when the client sent none. */
  readonly digest?: FileDigest;
  bytes(): Promise<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  stream(): ReadableStream<Uint8Array>;
}

/** A file to offer the client for download. */
export interface FileOffer {
  /** A file name with an extension and no folders. */
  name: string;
  mimeType: string;
  /** The bytes, or text sent as UTF-8. */
  data: Uint8Array | ArrayBuffer | string;
}

/** What became of an offer. */
export interface OfferedFile {
  /** Whether the result lists the file for download: false when the client did not declare `download`. */
  delivered: boolean;
  name: string;
  size: number;
}

/** `this.files` in a tool: the files the call passed, and the files the result offers. */
export interface ToolFiles {
  /** The checked file a file argument names; throws when the call passed no such file. */
  get(file: FileInput | string): FileHandle;
  /** Every file the call passed, in argument order. */
  list(): FileHandle[];
  /** Whether a file offered now reaches the client: it declared `download`, and the server offers downloads. */
  readonly canOffer: boolean;
  /** Offer a file for download; the result's `content` should say what it is. */
  offer(file: FileOffer): Promise<OfferedFile>;
  /** Stops the call with `-32021` when the client can't take a download, before the tool does its work. */
  requireDownload(): void;
}
