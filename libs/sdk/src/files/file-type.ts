/** Media types of files: what `accept` lets in, and what a file's first bytes say it is. */

const OCTET_STREAM = 'application/octet-stream';

const TYPE_OF_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
};

/** Media types whose files start with a signature, which the bytes must carry. */
const SIGNATURES: Array<{ type: string; bytes: number[]; offset?: number }> = [
  { type: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { type: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { type: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  { type: 'image/webp', bytes: [0x57, 0x45, 0x42, 0x50], offset: 8 },
  { type: 'application/zip', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { type: 'application/gzip', bytes: [0x1f, 0x8b] },
];

function essenceOf(mediaType: string): string {
  const semicolon = mediaType.indexOf(';');
  return (semicolon === -1 ? mediaType : mediaType.slice(0, semicolon)).trim().toLowerCase();
}

function extensionOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : undefined;
}

/** The media type a file's first bytes name, or undefined when they carry no signature this knows. */
export function sniffMediaType(bytes: Uint8Array): string | undefined {
  const match = SIGNATURES.find(({ bytes: signature, offset = 0 }) =>
    signature.every((byte, index) => bytes[offset + index] === byte),
  );
  return match?.type;
}

function typeMatches(mediaType: string, accepted: string): boolean {
  const type = essenceOf(mediaType);
  const entry = essenceOf(accepted);
  if (entry === '*/*' || entry === type) return true;
  return entry.endsWith('/*') && type.startsWith(entry.slice(0, -1));
}

/** Whether `accept` takes a file of `mediaType` named `name`; no `accept` takes every file. */
export function isAccepted(accept: readonly string[] | undefined, mediaType: string, name?: string): boolean {
  if (!accept || accept.length === 0) return true;
  const extension = extensionOf(name);
  return accept.some((entry) =>
    entry.startsWith('.') ? entry.toLowerCase() === extension : typeMatches(mediaType, entry),
  );
}

/**
 * Whether a file's declared type passes `accept` before its bytes arrive. A client sends
 * `application/octet-stream` for a type it does not know, and `text/plain` for many text formats, so those pass
 * when the name's extension does; the bytes are checked when they arrive.
 */
export function isDeclaredTypeAccepted(accept: readonly string[] | undefined, mediaType: string, name?: string) {
  if (isAccepted(accept, mediaType, name)) return true;
  const generic = essenceOf(mediaType) === OCTET_STREAM || essenceOf(mediaType) === 'text/plain';
  const byExtension = TYPE_OF_EXTENSION[extensionOf(name) ?? ''];
  return generic && (byExtension === undefined || isAccepted(accept, byExtension, name));
}

/**
 * Whether a file's bytes pass `accept`: the type their signature names when they carry one, else the type the
 * declared type or the name's extension gives, and never a type whose signature the bytes lack.
 */
export function areBytesAccepted(
  accept: readonly string[] | undefined,
  bytes: Uint8Array,
  mediaType: string,
  name?: string,
): boolean {
  if (!accept || accept.length === 0) return true;
  const sniffed = sniffMediaType(bytes);
  if (sniffed) return isAccepted(accept, sniffed, name) || accept.some((entry) => essenceOf(entry) === '*/*');
  const claimed = essenceOf(mediaType) === OCTET_STREAM ? TYPE_OF_EXTENSION[extensionOf(name) ?? ''] : mediaType;
  if (!claimed || SIGNATURES.some(({ type }) => type === essenceOf(claimed))) return false;
  return isAccepted(accept, claimed, name);
}
