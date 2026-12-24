import { canonicalJson, sha256Hex } from '@frontmcp/utils';

/** What an answer is kept with, so a call that runs again gives it to the same question only: its text and its form. */
export function questionDigest(message: string, requestedSchema: Record<string, unknown>): string {
  // As a client or a store reads the form: what JSON leaves out does not count
  return sha256Hex(canonicalJson(JSON.parse(JSON.stringify({ message, requestedSchema }))));
}
