/**
 * The client side of the MCP files extension (`io.modelcontextprotocol/files`, experimental), for tests: the
 * `FileInput` of a file, and the transfers to the targets a server issues.
 */
import type { DownloadTarget, FileInput, UploadTarget } from '@frontmcp/protocol';
import { base64Encode, base64urlEncode, randomBytes, sha256Base64url } from '@frontmcp/utils';

/** A file a test passes to a tool. */
export interface TestFile {
  /** The file's bytes, or text sent as UTF-8. */
  data: Uint8Array | string;
  name?: string;
  /** @default 'application/octet-stream' */
  mimeType?: string;
  /** Send the bytes inline as `data` instead of out of band. @default false */
  inline?: boolean;
  /** Send the SHA-256 digest of the bytes. @default true */
  digest?: boolean;
  /** The `FileInput.id`; defaults to one per file of the call. */
  id?: string;
}

export function bytesOfTestFile(file: TestFile): Uint8Array {
  return typeof file.data === 'string' ? new TextEncoder().encode(file.data) : file.data;
}

/** The `FileInput` a client sends for a file. */
export function fileInputOf(file: TestFile, id: string): FileInput {
  const bytes = bytesOfTestFile(file);
  return {
    id: file.id ?? id,
    ...(file.name !== undefined && { name: file.name }),
    mimeType: file.mimeType ?? 'application/octet-stream',
    size: bytes.byteLength,
    ...(file.digest !== false && { digest: { algorithm: 'sha-256' as const, value: sha256Base64url(bytes) } }),
    ...(file.inline && bytes.byteLength > 0 && { data: base64Encode(bytes) }),
  };
}

/** A target's URL: its `url`, or its `path` appended to the MCP address's path, before the query. */
export function targetUrlOf(target: Pick<UploadTarget, 'url' | 'path'>, mcpAddress: string): string {
  if (target.url) return target.url;
  const address = new URL(mcpAddress);
  const base = address.pathname.endsWith('/') ? address.pathname.slice(0, -1) : address.pathname;
  address.pathname = `${base}${target.path ?? ''}`;
  return address.toString();
}

function quoted(value: string): string {
  return value.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function baseNameOf(name: string | undefined): string {
  const base = (name ?? '').split(/[/\\]/).pop() ?? '';
  return base === '' || base === '.' || base === '..' ? 'file' : base;
}

/** A `multipart/form-data` body: the target's fields in order, then the file, named `fileField`. */
function multipartOf(
  form: NonNullable<UploadTarget['form']>,
  file: { bytes: Uint8Array; name?: string; mimeType: string },
): { body: Uint8Array; contentType: string } {
  const boundary = `----frontmcp-${base64urlEncode(randomBytes(18))}`;
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const field of form.fields) {
    parts.push(
      encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${quoted(field.name)}"\r\n\r\n`),
      encoder.encode(`${field.value}\r\n`),
    );
  }
  parts.push(
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(form.fileField)}"; ` +
        `filename="${quoted(baseNameOf(file.name))}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
    ),
    file.bytes,
    encoder.encode(`\r\n--${boundary}--\r\n`),
  );
  const body = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Send one file to an upload target, as the extension says a client does; resolves to the HTTP status. */
export async function uploadToTarget(
  target: UploadTarget,
  file: { bytes: Uint8Array; name?: string; mimeType: string },
  mcpAddress: string,
): Promise<number> {
  if (target.credentials !== 'omit')
    throw new Error('McpTestClient sends files only to targets with credentials "omit"');
  const url = targetUrlOf(target, mcpAddress);
  const method = target.method ?? 'PUT';
  const headers: Record<string, string> = { ...(target.headers ?? {}) };
  let body: Uint8Array = file.bytes;
  if (target.form) {
    const multipart = multipartOf(target.form, file);
    body = multipart.body;
    headers['Content-Type'] = multipart.contentType;
  }
  const response = await fetch(url, {
    method,
    headers,
    body: body as Uint8Array<ArrayBuffer>,
    redirect: 'manual',
    credentials: 'omit',
  });
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
}

/** Fetch a download target, whole or one `Range`. */
export function fetchDownload(target: DownloadTarget, mcpAddress: string, range?: string): Promise<Response> {
  return fetch(targetUrlOf(target, mcpAddress), {
    headers: { ...(target.headers ?? {}), ...(range !== undefined && { Range: range }) },
    redirect: 'manual',
    credentials: 'omit',
  });
}
