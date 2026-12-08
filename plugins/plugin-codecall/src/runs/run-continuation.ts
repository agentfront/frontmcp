import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import type { CarriedRunContinuation } from './run-record.types';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A continuation as stored or carried (`{"runId","pauseId"}` or `{"runId","ended":true}`), or undefined for anything else. */
export function continuationOf(text: string | undefined): CarriedRunContinuation | undefined {
  if (!text) return undefined;
  try {
    const { runId, pauseId, ended } = JSON.parse(text) as Record<string, unknown>;
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return undefined;
    if (pauseId !== undefined && (typeof pauseId !== 'string' || !RUN_ID.test(pauseId))) return undefined;
    if (ended !== undefined && (ended !== true || pauseId !== undefined)) return undefined;
    return { runId, ...(pauseId !== undefined && { pauseId }), ...(ended === true && { ended }) };
  } catch {
    return undefined;
  }
}

/** The key of a request a link names: the tool and the SHA-256 of its arguments' canonical JSON. */
export function requestKeyOf(tool: string, args: unknown): string {
  return `${tool}:${sha256Hex(canonicalJson(args ?? null))}`;
}

/** The key of the `codecall.execute` request that ran `script` with `allowedTools`: the request a paused run is linked to. */
export function executeRequestKeyOf({ script, allowedTools }: { script: string; allowedTools?: string[] }): string {
  return requestKeyOf('codecall.execute', { script, allowedTools });
}
