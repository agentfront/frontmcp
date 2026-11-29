import * as http from 'node:http';
import type { Socket } from 'node:net';

import { createSharedServerNonce, verifySharedServerIdentity } from '@frontmcp/auth';
import { readTextWithLimit } from '@frontmcp/utils';

import { SharedServerIdentityError } from '../errors/shared-server.errors';
import { nodeHttpFetch, unixSocketFetch } from './unix-socket-fetch';

/** Where a shared server answers an identity challenge; it needs no token, since the token comes after. */
export const SHARED_IDENTIFY_PATH = '/.well-known/frontmcp-shared-server';
/** Where a session holding the token asks an older server to drain, so it can start a newer one. */
export const SHARED_DRAIN_PATH = `${SHARED_IDENTIFY_PATH}/drain`;
/** Set on a refusal from a shared server that is exiting: the session sends the request to the next server instead. */
export const SHARED_STATE_HEADER = 'x-frontmcp-shared-server';
export const SHARED_EXITING = 'exiting';
/** The longest version a shared server states. */
export const MAX_SHARED_VERSION_LENGTH = 256;

const IDENTIFY_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 1_024;

export interface SharedEndpoint {
  /** What the server's proof is bound to: `unix:<socket path>`, or `http://127.0.0.1:<port>`. */
  id: string;
  baseUrl: string;
  fetch: typeof fetch;
}

export function unixEndpoint(socketPath: string): SharedEndpoint {
  return { id: `unix:${socketPath}`, baseUrl: 'http://localhost', fetch: unixSocketFetch(socketPath) };
}

export function httpEndpoint(port: number): SharedEndpoint {
  const baseUrl = `http://127.0.0.1:${port}`;
  return { id: baseUrl, baseUrl, fetch: (input, init) => fetch(input, init) };
}

/**
 * The answer's JSON, unless it does not say its length or is longer than a proof, before or after decompression: it
 * must not fill the memory.
 */
async function readAnswer(response: Response): Promise<unknown> {
  const length = Number(response.headers.get('content-length') ?? Number.NaN);
  if (!(length <= MAX_ANSWER_BYTES)) {
    await response.body?.cancel();
    return undefined;
  }
  try {
    return JSON.parse(await readTextWithLimit(response, MAX_ANSWER_BYTES));
  } catch {
    return undefined;
  }
}

/**
 * `refused`: something answered, but it did not prove it holds the key; `verified` carries the version it proved.
 * `exiting`: it says it is exiting, and `proven` whether it proved it holds the key as it said so; it is sent nothing
 * more either way.
 */
export type IdentifyResult =
  | { outcome: 'verified'; version: string }
  | { outcome: 'refused' }
  | { outcome: 'exiting'; proven: boolean }
  | { outcome: 'unreachable' };

/** A version a shared server states: printable ASCII, since sessions and servers write it to their logs. */
export function isSharedVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[\x20-\x7e]+$/.test(value) && value.length <= MAX_SHARED_VERSION_LENGTH;
}

/** Challenge whatever listens on `endpoint` with a fresh nonce, sending it nothing else. */
export async function identifySharedServer(
  endpoint: SharedEndpoint,
  proofKey: Uint8Array,
  timeoutMs = IDENTIFY_TIMEOUT_MS,
): Promise<IdentifyResult> {
  const nonce = createSharedServerNonce();
  let response: Response;
  try {
    response = await endpoint.fetch(`${endpoint.baseUrl}${SHARED_IDENTIFY_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce }),
      signal: AbortSignal.timeout(Math.min(timeoutMs, IDENTIFY_TIMEOUT_MS)),
    });
  } catch {
    return { outcome: 'unreachable' };
  }
  const exiting = response.status === 503 && response.headers.get(SHARED_STATE_HEADER) === SHARED_EXITING;
  if (!response.ok && !exiting) {
    await response.body?.cancel();
    return { outcome: 'refused' };
  }
  const answer = await readAnswer(response);
  const { proof, version } = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
  const proven =
    isSharedVersion(version) && verifySharedServerIdentity(proofKey, { endpoint: endpoint.id, nonce, version }, proof);
  if (exiting) return { outcome: 'exiting', proven };
  return proven ? { outcome: 'verified', version } : { outcome: 'refused' };
}

/**
 * Challenge the endpoint over HTTP before every request, and send the request on the connection that answered: when
 * that connection closed in between, the request fails unsent, so a process on the port of a server that stopped
 * never gets one.
 */
export function fetchAfterIdentity(endpoint: SharedEndpoint, proofKey: Uint8Array): typeof fetch {
  const { hostname, port } = new URL(endpoint.baseUrl);
  return async (input, init) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let answered: Socket | undefined;
    const challenge = nodeHttpFetch({ host: hostname, port, agent }, (socket) => {
      answered = socket;
      return undefined;
    });
    const { outcome } = await identifySharedServer({ ...endpoint, fetch: challenge }, proofKey);
    if (outcome !== 'verified') {
      agent.destroy();
      throw new SharedServerIdentityError(endpoint.id);
    }
    const onAnsweredConnection = nodeHttpFetch(
      { host: hostname, port, agent, headers: { connection: 'close' } },
      (socket) => (socket === answered ? undefined : new SharedServerIdentityError(endpoint.id)),
    );
    return onAnsweredConnection(input, init);
  };
}

/** Ask a server, with its token, to drain for a session of `version`: `true` once it agreed, as it does for a newer one. */
export async function requestSharedServerDrain(
  server: { endpoint: SharedEndpoint; fetch: typeof fetch; token: string },
  version: string,
): Promise<boolean> {
  try {
    const response = await server.fetch(`${server.endpoint.baseUrl}${SHARED_DRAIN_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ version }),
      signal: AbortSignal.timeout(IDENTIFY_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.status === 202;
  } catch {
    return false;
  }
}
