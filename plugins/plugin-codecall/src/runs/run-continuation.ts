import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import type { CodeCallRunContinuation } from './run-record.types';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A continuation as stored or carried (`{"runId","pauseId"}`), or undefined for anything else. */
export function continuationOf(text: string | undefined): CodeCallRunContinuation | undefined {
  if (!text) return undefined;
  try {
    const { runId, pauseId } = JSON.parse(text) as Record<string, unknown>;
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return undefined;
    if (pauseId !== undefined && (typeof pauseId !== 'string' || !RUN_ID.test(pauseId))) return undefined;
    return { runId, ...(pauseId !== undefined && { pauseId }) };
  } catch {
    return undefined;
  }
}

/** The key of a request a link names: the tool and the SHA-256 of its arguments' canonical JSON. */
export function requestKeyOf(tool: string, args: unknown): string {
  return `${tool}:${sha256Hex(canonicalJson(args ?? null))}`;
}
