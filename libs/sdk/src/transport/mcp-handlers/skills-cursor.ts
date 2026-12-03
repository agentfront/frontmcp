import { base64urlDecode, base64urlEncode } from '@frontmcp/utils';

import { PublicMcpError } from '../../errors';

const CURSOR_PREFIX = 'offset:';

/** An opaque `nextCursor` naming where the next page starts. */
export function encodeOffsetCursor(offset: number): string {
  return base64urlEncode(new TextEncoder().encode(`${CURSOR_PREFIX}${offset}`));
}

/** Where the page a cursor names starts; an invalid cursor answers invalid params (-32602). */
export function decodeOffsetCursor(cursor: string): number {
  let decoded = '';
  try {
    decoded = new TextDecoder().decode(base64urlDecode(cursor));
  } catch {
    // reported below
  }
  const offset = decoded.startsWith(CURSOR_PREFIX) ? Number(decoded.slice(CURSOR_PREFIX.length)) : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new PublicMcpError('Invalid cursor', 'INVALID_PARAMS', 400);
  }
  return offset;
}
